/**
 * The master update check (task VM-1334, SPEC §17.45.9): every `updates.interval_hours` the master looks for a newer
 * release of itself and remembers what it found (a small JSON file in the data dir), so Settings › Updates & backups
 * and the Updates inbox item (the digest, VM-486) can show it with the command that installs it (VM-1582).
 *
 * - Channel `stable`: the newest `vX.Y.Z` tag of the image on GHCR (`ghcr.io/vibemachine-hq/vibemachine`, anonymous
 *   pull token, no GitHub token) and its GitHub release notes; newer = a higher version than the running build's.
 * - Channel `prerelease` (task VM-1360; `main` is its old name): the newest by semver of the stable tags, the release
 *   candidates `vX.Y.Z-rc.N` and the nightlies `X.Y.Z-nightly.YYYYMMDD[.N]` of develop (`.github/workflows/nightly.yml`),
 *   so never older than the newest stable. A release or rc has its GitHub release notes (since the previous release,
 *   VM-1477); a nightly published as a GitHub pre-release (VM-1476) has its notes too (since the previous
 *   pre-release); a nightly whose pre-release has no notes: its commit is its own immutable git tag
 *   `X.Y.Z-nightly.YYYYMMDD` (VM-1588: no moving `nightly` tag) and its notes are the commit subjects since the running
 *   build. Newer = a higher version than the running build's (build metadata `+<sha>` ignored).
 * - "Available" is recomputed against the running build on every read, so a master that was just updated stops
 *   offering its own version before the next check.
 * Nothing is installed by the check, nor by anything else in the master (VM-1582: the owner runs the update command).
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { compareVersions } from '@vibem/node';
import { masterUpdateChannel, type MasterRelease, type MasterUpdateChannel } from '@vibem/shared';

export const DEFAULT_UPDATE_IMAGE = 'ghcr.io/vibemachine-hq/vibemachine';
export const DEFAULT_UPDATE_REPO = 'vibemachine-hq/vibemachine';
export const DEFAULT_GITHUB_API = 'https://api.github.com';
/** How often the timer looks whether a check is due (the interval itself is hours). */
export const RELEASE_CHECK_TICK_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const NOTES_MAX = 20_000;
const MAX_TAG_PAGES = 10;
const USER_AGENT = 'VibeMachine-update-check';
/** Manifest types a pull accepts, multi-arch first (the digest is the one `docker pull` records). */
const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const STABLE_TAG = /^v(\d+\.\d+\.\d+)$/;
const RC_TAG = /^v(\d+\.\d+\.\d+-rc\.\d+)$/;
/** `X.Y.Z-nightly.YYYYMMDD`, or `….YYYYMMDD.N` for a later pre-release of the same day (VM-1949; semver: after the day's first). */
const NIGHTLY_TAG = /^(\d+\.\d+\.\d+-nightly\.(\d{4})(\d{2})(\d{2})(?:\.[1-9]\d*)?)$/;

export interface UpdatesConfig {
  check: boolean;
  /** `main` (the old name of `prerelease`) is read as `prerelease`. */
  channel: MasterUpdateChannel | 'main';
  interval_hours: number;
  /** The update command shown with an available release (`{tag}`), null: the install.sh line or none (VM-1582). */
  command: string | null;
  /** The release the owner skipped (VM-2125); optional for configs of tests. */
  skipped_version?: string | null;
}

export interface RunningBuild {
  version: string;
  commit: string | null;
}

/** A commit of the repo. */
export interface SourceCommit {
  sha: string;
  message: string;
  date: string | null;
  url: string | null;
}

/** Where releases come from; tests pass a fake. */
export interface ReleaseSource {
  /** Every tag of the image. */
  tags(signal?: AbortSignal): Promise<string[]>;
  /** The GitHub release of a tag (null: no release for it). */
  release(
    tag: string,
    signal?: AbortSignal,
  ): Promise<{ notes: string | null; url: string | null; published_at: string | null; commit: string | null } | null>;
  /** The commit a ref (a branch or a tag such as `0.5.1-nightly.20261209`) points at; null when there is no such ref. */
  commit(ref: string, signal?: AbortSignal): Promise<SourceCommit | null>;
  /** How `head` relates to `base` (null: unknown, e.g. `base` is no commit of the repo) and the commits in between. */
  compare(
    base: string,
    head: string,
    signal?: AbortSignal,
  ): Promise<{
    status: 'ahead' | 'behind' | 'identical' | 'diverged';
    commits: SourceCommit[];
    url: string | null;
  } | null>;
  /**
   * The manifest digest of a tag (`sha256:<hex>`, task VM-62: an update deploys exactly the image the owner approved);
   * null when the registry did not say. Optional for fakes.
   */
  digest?(tag: string, signal?: AbortSignal): Promise<string | null>;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface GitHubReleaseSourceOptions {
  /** `<registry>/<path>` of the image (default {@link DEFAULT_UPDATE_IMAGE}). */
  image?: string;
  /** `<owner>/<repo>` on GitHub (default {@link DEFAULT_UPDATE_REPO}). */
  repo?: string;
  api?: string;
  fetch?: Fetch;
}

/** `Bearer realm="https://ghcr.io/token",service="ghcr.io",scope="repository:x:pull"` → its parameters. */
export function parseBearerChallenge(header: string | null): Record<string, string> | null {
  if (!header || !/^bearer\s/i.test(header)) return null;
  const out: Record<string, string> = {};
  for (const m of header.slice(7).matchAll(/(\w+)="([^"]*)"/g)) out[m[1]!.toLowerCase()] = m[2]!;
  return out.realm ? out : null;
}

/** The `next` URL of a `Link` header, resolved against `base`. */
function nextLink(header: string | null, base: string): string | null {
  const m = header ? /<([^>]+)>\s*;\s*rel="?next"?/.exec(header) : null;
  return m ? new URL(m[1]!, base).toString() : null;
}

const subject = (message: string) => message.split('\n', 1)[0]!.trim();

/** GHCR (any OCI registry with anonymous bearer tokens) for the tags, the GitHub REST API for notes and commits. */
export function githubReleaseSource(opts: GitHubReleaseSourceOptions = {}): ReleaseSource {
  const image = opts.image ?? DEFAULT_UPDATE_IMAGE;
  const slash = image.indexOf('/');
  const registry = image.slice(0, slash);
  const path = image.slice(slash + 1);
  const repo = opts.repo ?? DEFAULT_UPDATE_REPO;
  const api = (opts.api ?? DEFAULT_GITHUB_API).replace(/\/+$/, '');
  const plain: Fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  // "fetch failed" says nothing: name the host and the cause (ECONNREFUSED, ENOTFOUND, a timeout).
  const doFetch: Fetch = async (url, init) => {
    try {
      return await plain(url, init);
    } catch (err) {
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const why = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
      throw new Error(`${new URL(url).host} unreachable: ${why}`, { cause: err });
    }
  };
  const timed = (signal?: AbortSignal) =>
    signal
      ? AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)])
      : AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  let token: string | null = null;

  const github = async (url: string, signal?: AbortSignal): Promise<Response> =>
    doFetch(`${api}${url}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': USER_AGENT },
      signal: timed(signal),
    });
  const githubJson = async <T>(url: string, signal?: AbortSignal): Promise<T | null> => {
    const res = await github(url, signal);
    if (res.status === 404 || res.status === 422) return null;
    if (!res.ok) throw new Error(`GitHub ${url.split('?')[0]} answered ${res.status}`);
    return (await res.json()) as T;
  };
  const registryGet = async (url: string, signal?: AbortSignal, accept = 'application/json'): Promise<Response> => {
    const headers: Record<string, string> = { accept, 'user-agent': USER_AGENT };
    if (token) headers.authorization = `Bearer ${token}`;
    let res = await doFetch(url, { headers, signal: timed(signal) });
    if (res.status !== 401) return res;
    // An anonymous pull token from the realm the registry names (GHCR: ghcr.io/token), then once more.
    const challenge = parseBearerChallenge(res.headers.get('www-authenticate'));
    if (!challenge) return res;
    const q = new URLSearchParams();
    if (challenge.service) q.set('service', challenge.service);
    q.set('scope', challenge.scope ?? `repository:${path}:pull`);
    const t = await doFetch(`${challenge.realm}?${q}`, {
      headers: { 'user-agent': USER_AGENT },
      signal: timed(signal),
    });
    if (!t.ok) {
      throw new Error(
        `${registry} refused an anonymous pull token (${t.status}): ${image} is not published or not public`,
      );
    }
    const body = (await t.json()) as { token?: string; access_token?: string };
    token = body.token ?? body.access_token ?? null;
    if (!token) throw new Error(`${registry} sent no pull token`);
    res = await doFetch(url, { headers: { ...headers, authorization: `Bearer ${token}` }, signal: timed(signal) });
    return res;
  };
  const commit = (c: {
    sha: string;
    html_url?: string;
    commit?: { message?: string; committer?: { date?: string } | null };
  }): SourceCommit => ({
    sha: c.sha,
    message: c.commit?.message ?? '',
    date: c.commit?.committer?.date ?? null,
    url: c.html_url ?? null,
  });

  // Like Docker, a registry on this machine is plain http (a local mirror or a test registry).
  const scheme = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/.test(registry) ? 'http' : 'https';

  return {
    async tags(signal) {
      const tags: string[] = [];
      let url: string | null = `${scheme}://${registry}/v2/${path}/tags/list?n=1000`;
      for (let page = 0; url && page < MAX_TAG_PAGES; page++) {
        const res = await registryGet(url, signal);
        if (res.status === 404) throw new Error(`${image} is not on ${registry} (404)`);
        if (!res.ok) throw new Error(`${registry} answered ${res.status} for the tags of ${path}`);
        const body = (await res.json()) as { tags?: string[] | null };
        tags.push(...(body.tags ?? []));
        url = nextLink(res.headers.get('link'), url);
      }
      return tags;
    },
    async digest(tag, signal) {
      // The digest of what `docker pull <image>:<tag>` gets: the multi-arch index (or a single manifest).
      const res = await registryGet(
        `${scheme}://${registry}/v2/${path}/manifests/${encodeURIComponent(tag)}`,
        signal,
        MANIFEST_ACCEPT,
      );
      if (!res.ok) return null;
      const digest = res.headers.get('docker-content-digest');
      return digest && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null;
    },
    async release(tag, signal) {
      const r = await githubJson<{
        body?: string | null;
        html_url?: string;
        published_at?: string | null;
        target_commitish?: string;
      }>(`/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, signal);
      if (!r) return null;
      const target = r.target_commitish && /^[0-9a-f]{40}$/.test(r.target_commitish) ? r.target_commitish : null;
      return {
        notes: r.body ? r.body.slice(0, NOTES_MAX) : null,
        url: r.html_url ?? null,
        published_at: r.published_at ?? null,
        commit: target,
      };
    },
    async commit(ref, signal) {
      const c = await githubJson<Parameters<typeof commit>[0]>(
        `/repos/${repo}/commits/${encodeURIComponent(ref)}`,
        signal,
      );
      return c ? commit(c) : null;
    },
    async compare(base, head, signal) {
      const c = await githubJson<{
        status: 'ahead' | 'behind' | 'identical' | 'diverged';
        html_url?: string;
        commits?: Parameters<typeof commit>[0][];
      }>(`/repos/${repo}/compare/${encodeURIComponent(base)}...${encodeURIComponent(head)}`, signal);
      if (!c) return null;
      return { status: c.status, commits: (c.commits ?? []).map(commit), url: c.html_url ?? null };
    },
  };
}

/** The digest of a tag, best effort (null when the source cannot say or fails). */
async function digestOf(source: ReleaseSource, tag: string): Promise<string | null> {
  if (!source.digest) return null;
  return source.digest(tag).catch(() => null);
}

/** What the last check found. */
export interface ReleaseCheckState {
  checked_at: string | null;
  /** The channel it looked at. */
  channel: MasterUpdateChannel | null;
  latest: MasterRelease | null;
  /** Unused since VM-1360 (versions decide); kept for state files of older builds. */
  ahead: boolean | null;
  error: string | null;
}

const EMPTY: ReleaseCheckState = {
  checked_at: null,
  channel: null,
  latest: null,
  ahead: null,
  error: null,
};

export interface ReleaseStateStore {
  read(): ReleaseCheckState | null;
  write(state: ReleaseCheckState): void;
}

export function memoryStateStore(initial: ReleaseCheckState | null = null): ReleaseStateStore {
  let state = initial;
  return { read: () => state, write: (s) => void (state = s) };
}

/** A JSON file (written atomically); an unreadable one counts as no check yet. */
export function fileStateStore(file: string): ReleaseStateStore {
  return {
    read() {
      try {
        return { ...EMPTY, ...(JSON.parse(readFileSync(file, 'utf8')) as Partial<ReleaseCheckState>) };
      } catch {
        return null;
      }
    },
    write(state) {
      writeFileSync(`${file}.tmp`, JSON.stringify(state, null, 2), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    },
  };
}

/** The newest stable `vX.Y.Z` of a tag list (null: none). */
export function newestStable(tags: readonly string[]): { tag: string; version: string } | null {
  let best: { tag: string; version: string } | null = null;
  for (const tag of tags) {
    const m = STABLE_TAG.exec(tag);
    if (m && (!best || compareVersions(m[1]!, best.version) > 0)) best = { tag, version: m[1]! };
  }
  return best;
}

/** A version without build metadata (`0.6.1-nightly.20261209+1a2b3c4d` → `0.6.1-nightly.20261209`). */
const semver = (v: string) => v.replace(/\+.*$/, '');

/** A tag of the prerelease channel, or null for others (`sha-…`, `main`, `latest`, `nightly`). */
export function prereleaseTag(
  tag: string,
): { tag: string; version: string; kind: MasterRelease['kind']; nightly: string | null } | null {
  const stable = STABLE_TAG.exec(tag);
  if (stable) return { tag, version: stable[1]!, kind: 'release', nightly: null };
  const rc = RC_TAG.exec(tag);
  if (rc) return { tag, version: rc[1]!, kind: 'rc', nightly: null };
  const n = NIGHTLY_TAG.exec(tag);
  if (n) return { tag, version: n[1]!, kind: 'nightly', nightly: `${n[2]}-${n[3]}-${n[4]}` };
  return null;
}

/** The newest tag of the prerelease channel (releases, rcs and nightlies by semver); null: none. */
export function newestPrerelease(tags: readonly string[]): ReturnType<typeof prereleaseTag> {
  let best: ReturnType<typeof prereleaseTag> = null;
  for (const tag of tags) {
    const t = prereleaseTag(tag);
    if (t && (!best || compareVersions(t.version, best.version) > 0)) best = t;
  }
  return best;
}

/** `latest` is newer than the running build (pure; build metadata is ignored). */
export function isNewer(latest: MasterRelease | null, _ahead: boolean | null, build: RunningBuild): boolean {
  if (!latest) return false;
  return compareVersions(semver(latest.version), semver(build.version)) > 0;
}

/**
 * The skip still counts (VM-2125): a skipped version the running build has not reached yet. Once the master runs it
 * (or a newer build) the skip is spent.
 */
export function activeSkip(skipped: string | null | undefined, build: RunningBuild): string | null {
  if (!skipped) return null;
  return compareVersions(semver(build.version), semver(skipped)) >= 0 ? null : skipped;
}

/** `latest` is skipped: not newer than the version the owner skipped (VM-2125: a newer release notifies again). */
export function isSkipped(latest: Pick<MasterRelease, 'version'> | null, skipped: string | null): boolean {
  if (!latest || !skipped) return false;
  return compareVersions(semver(latest.version), semver(skipped)) <= 0;
}

/** A nightly's release notes: the subjects of the commits since the running build, newest first. */
function nightlyNotes(commits: readonly SourceCommit[]): string | null {
  if (commits.length === 0) return null;
  const lines = [...commits].reverse().map((c) => `- ${subject(c.message)} (${c.sha.slice(0, 8)})`);
  return lines.join('\n').slice(0, NOTES_MAX);
}

export interface MasterReleaseCheckDeps {
  config: () => UpdatesConfig;
  /** null: no source (tests without one; checks fail with a clear error). */
  source: ReleaseSource | null;
  store: ReleaseStateStore;
  build: RunningBuild;
  now?: () => number;
  /** The state changed (a check ended): the Updates digest follows. */
  onChange?: (state: ReleaseCheckState) => void;
  log?: (msg: string, err?: unknown) => void;
}

export class MasterReleaseCheck {
  private running: Promise<ReleaseCheckState> | null = null;
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;

  constructor(private readonly deps: MasterReleaseCheckDeps) {}

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** The configured channel (`main` read as `prerelease`, VM-1360). */
  private channel(): MasterUpdateChannel {
    return masterUpdateChannel(this.deps.config().channel);
  }

  state(): ReleaseCheckState {
    return this.deps.store.read() ?? EMPTY;
  }

  /** The digest the last check found for `tag` (VM-62), null when it found another tag or no digest. */
  digestOf(tag: string): string | null {
    const latest = this.state().latest;
    return latest?.tag === tag ? (latest.digest ?? null) : null;
  }

  /** The newest release of the configured channel when it is newer than the running build; else null. */
  available(): MasterRelease | null {
    const s = this.state();
    if (!s.latest || s.channel !== this.channel()) return null;
    return isNewer(s.latest, s.ahead, this.deps.build) ? s.latest : null;
  }

  /** The skipped version that still counts (VM-2125), null when none or the running build reached it. */
  skipped(): string | null {
    return activeSkip(this.deps.config().skipped_version, this.deps.build);
  }

  /** {@link available} unless the owner skipped it (VM-2125): what the notice and the Updates inbox item offer. */
  notify(): MasterRelease | null {
    const release = this.available();
    return release && !isSkipped(release, this.skipped()) ? release : null;
  }

  /** When the next scheduled check is due (null with the check off). */
  nextCheckAt(): string | null {
    const cfg = this.deps.config();
    if (!cfg.check) return null;
    const last = this.state().checked_at;
    const at = last ? Date.parse(last) + cfg.interval_hours * 3_600_000 : this.now();
    return new Date(Math.max(at, this.now())).toISOString();
  }

  due(): boolean {
    const cfg = this.deps.config();
    if (!cfg.check) return false;
    const s = this.state();
    // A changed channel is looked at again at once.
    if (!s.checked_at || s.channel !== this.channel()) return true;
    return this.now() - Date.parse(s.checked_at) >= cfg.interval_hours * 3_600_000;
  }

  /** Checks now (one at a time: a second call shares the first). */
  check(): Promise<ReleaseCheckState> {
    this.running ??= this.run().finally(() => (this.running = null));
    return this.running;
  }

  private async run(): Promise<ReleaseCheckState> {
    const cfg = { ...this.deps.config(), channel: this.channel() };
    const before = this.state();
    const at = new Date(this.now()).toISOString();
    let next: ReleaseCheckState;
    try {
      if (!this.deps.source) throw new Error('no release source on this master');
      const found =
        cfg.channel === 'stable' ? await this.stable(this.deps.source) : await this.prerelease(this.deps.source);
      next = { ...before, checked_at: at, channel: cfg.channel, latest: found.latest, ahead: null, error: null };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // A failed check keeps what the one before found (of the same channel).
      next = {
        ...before,
        ...(before.channel === cfg.channel ? {} : { latest: null, ahead: null }),
        checked_at: at,
        channel: cfg.channel,
        error: message.slice(0, 500),
      };
    }
    try {
      this.deps.store.write(next);
    } catch (err) {
      this.deps.log?.('update check: could not store the result', err);
    }
    this.deps.onChange?.(next);
    return next;
  }

  private async stable(source: ReleaseSource): Promise<{ latest: MasterRelease | null }> {
    const newest = newestStable(await source.tags());
    if (!newest) return { latest: null };
    return { latest: await this.released(source, { ...newest, kind: 'release', nightly: null }, 'stable') };
  }

  /** A release or release candidate with its GitHub release (notes, commit) when there is one. */
  private async released(
    source: ReleaseSource,
    t: NonNullable<ReturnType<typeof prereleaseTag>>,
    channel: MasterUpdateChannel,
  ): Promise<MasterRelease> {
    const [rel, digest] = await Promise.all([source.release(t.tag).catch(() => null), digestOf(source, t.tag)]);
    return {
      version: t.version,
      tag: t.tag,
      channel,
      kind: t.kind,
      nightly: null,
      commit: rel?.commit ?? null,
      published_at: rel?.published_at ?? null,
      notes: rel?.notes ?? null,
      url: rel?.url ?? null,
      digest,
    };
  }

  private async prerelease(source: ReleaseSource): Promise<{ latest: MasterRelease | null }> {
    const newest = newestPrerelease(await source.tags());
    if (!newest) return { latest: null };
    if (newest.kind !== 'nightly') return { latest: await this.released(source, newest, 'prerelease') };
    // A nightly published as a GitHub pre-release (VM-1476) has its notes: the changes since the previous pre-release
    // (VM-1477, scripts/release.mjs).
    const pre = await source.release(newest.tag).catch(() => null);
    if (pre?.notes) {
      const commit = pre.commit ?? (await source.commit(newest.tag).catch(() => null))?.sha ?? null;
      return {
        latest: {
          version: newest.version,
          tag: newest.tag,
          channel: 'prerelease',
          kind: 'nightly',
          nightly: newest.nightly,
          commit,
          published_at: pre.published_at,
          notes: pre.notes,
          url: pre.url,
          digest: await digestOf(source, newest.tag),
        },
      };
    }
    // Else the commit of its own git tag (immutable, VM-1588) and the commits since the running build.
    const head = await source.commit(newest.tag).catch(() => null);
    const base = this.deps.build.commit;
    const cmp = head && base && base !== head.sha ? await source.compare(base, head.sha).catch(() => null) : null;
    return {
      latest: {
        version: newest.version,
        tag: newest.tag,
        channel: 'prerelease',
        kind: 'nightly',
        nightly: newest.nightly,
        commit: head?.sha ?? null,
        published_at: head?.date ?? null,
        notes: cmp ? nightlyNotes(cmp.commits) : head?.message ? `- ${subject(head.message)}` : null,
        url: cmp?.url ?? head?.url ?? null,
        digest: await digestOf(source, newest.tag),
      },
    };
  }

  /** Checks whenever one is due (`updates.check`, `updates.interval_hours`); the first look right away. */
  start(tickMs = RELEASE_CHECK_TICK_MS): void {
    if (this.timer || this.stopped) return;
    const tick = () => {
      if (this.stopped || !this.due()) return;
      this.check().catch((err: unknown) => this.deps.log?.('update check', err));
    };
    this.timer = setInterval(tick, tickMs);
    this.timer.unref();
    setImmediate(tick);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.running?.catch(() => undefined);
  }
}
