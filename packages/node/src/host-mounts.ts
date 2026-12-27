/**
 * Mount sources of a containerised node (task VM-3074, SPEC §4.7.2). Docker resolves a run's bind mounts on its host,
 * which the node's own filesystem does not show: the sources are looked up in a throwaway inspection container with
 * the host's `/` read-only at `/host`. Symlinks are followed against that root, so the rules see the real host path.
 *
 * The container runs a fixed script (never a caller's command) as root with `DAC_READ_SEARCH` only: a source below a
 * private directory is found, and a login in an unreadable directory is not overlooked. It uses the node's own image,
 * which is always there (a fresh node has no run image yet).
 */
import { normalMountPath, pathWithin } from '@vibem/shared/node';
import { HOST_ROOT, HostInspector, type HostInspectDocker } from './host-inspect.js';
import { LOGIN_ENTRIES, MountUnreadable, nodeMountFs, type MountSourceView, type NodeMountFs } from './node-mounts.js';

const LOOKUP_TIMEOUT_S = 20;
/** How long the heartbeat reuses a source's result before it looks again. */
export const MOUNT_PRESENCE_TTL_MS = 60_000;

/** What the script prints per path. */
interface HostPath {
  /** The real path on the host; absent = missing or unreadable. */
  real?: string;
  usable?: boolean;
  /** The login entries of a directory. */
  logins?: string[];
  /** The errno code when the lookup failed. */
  code?: string;
}

/** `node -e <script> -- <root> <logins JSON> <paths JSON>` (exported for tests: it runs on a temp dir there). */
export const HOST_PATHS_SCRIPT = `
const fs = require('fs');
const [root, logins, paths] = [process.argv[1], JSON.parse(process.argv[2]), JSON.parse(process.argv[3])];
const at = (parts) => root + '/' + parts.join('/');
const fail = (code) => { throw Object.assign(new Error(code), { code }); };
const resolve = (path) => {
  let todo = path.split('/').filter(Boolean);
  let cur = [];
  let links = 0;
  while (todo.length) {
    const seg = todo.shift();
    if (seg === '.') continue;
    if (seg === '..') { cur.pop(); continue; }
    const next = [...cur, seg];
    const st = fs.lstatSync(at(next));
    if (st.isSymbolicLink()) {
      if (++links > 40) fail('ELOOP');
      const to = fs.readlinkSync(at(next));
      if (to.startsWith('/')) cur = [];
      todo = [...to.split('/').filter(Boolean), ...todo];
      continue;
    }
    if (todo.length && !st.isDirectory()) fail('ENOTDIR');
    cur = next;
  }
  return cur;
};
const out = {};
for (const path of paths) {
  try {
    const real = resolve(path);
    const st = fs.lstatSync(at(real));
    out[path] = {
      real: '/' + real.join('/'),
      usable: st.isDirectory() || st.isFile(),
      logins: st.isDirectory() ? fs.readdirSync(at(real)).filter((e) => logins.includes(e)) : [],
    };
  } catch (err) {
    out[path] = { code: err.code || 'error' };
  }
}
console.log(JSON.stringify(out));
`;

const MISSING = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);

/** A mount of the node's own container, as Docker reports it. */
interface OwnMount {
  Type?: string;
  Source?: string;
  Destination?: string;
}

export interface HostMountSourcesOptions {
  docker: HostInspectDocker;
  /** The container the node runs in. */
  selfContainer: string;
  /** Directories of the node (and master) as its container sees them; their host paths are never mounted. */
  privateDirs: readonly string[];
  nodeId?: string;
  log?: (msg: string) => void;
  /** What is mounted at `/host` (tests: a named volume where host binds are refused). */
  hostSource?: string;
  /** The node's own filesystem (tests). */
  ownFs?: NodeMountFs;
}

/** Looks mount sources up on the Docker host; rejects when the host cannot be read. */
export class HostMountSources {
  private self: { image: string; mounts: OwnMount[] } | null = null;

  constructor(private readonly opts: HostMountSourcesOptions) {}

  /** The node's image and mounts: fixed for the life of its container. */
  private async own(): Promise<{ image: string; mounts: OwnMount[] }> {
    if (this.self) return this.self;
    const c = await this.opts.docker.json<{ Image?: string; Mounts?: OwnMount[] | null }>(
      'GET',
      `/containers/${encodeURIComponent(this.opts.selfContainer)}/json`,
    );
    if (!c.Image) throw new Error("the node's own container has no image");
    return (this.self = { image: c.Image, mounts: c.Mounts ?? [] });
  }

  /** Host paths of the private directories, by the node's own mounts. */
  private privatePaths(mounts: readonly OwnMount[]): string[] {
    const out = new Set<string>();
    for (const dir of this.opts.privateDirs) {
      out.add(dir);
      for (const { Source: source, Destination: dest } of mounts) {
        if (!source?.startsWith('/') || !dest) continue;
        if (pathWithin(dir, dest)) out.add(normalMountPath(source + dir.slice(dest.length)) ?? source);
        else if (pathWithin(dest, dir)) out.add(source);
      }
    }
    return [...out];
  }

  private async lookUp(image: string, paths: readonly string[]): Promise<Record<string, HostPath>> {
    const { docker, nodeId, log, hostSource } = this.opts;
    const inspector = new HostInspector({
      docker,
      image,
      searchAll: true,
      ...(nodeId ? { nodeId } : {}),
      ...(log ? { log } : {}),
      ...(hostSource ? { hostSource } : {}),
    });
    const argv = ['node', '-e', HOST_PATHS_SCRIPT, '--', HOST_ROOT];
    const r = await inspector.run(
      { argv: [...argv, JSON.stringify([...LOGIN_ENTRIES]), JSON.stringify(paths)] },
      LOOKUP_TIMEOUT_S,
    );
    if (!r.ok) throw new Error(r.error ?? (r.stderr.trim().slice(-300) || `the lookup ended with ${r.exit_code}`));
    return JSON.parse(r.stdout) as Record<string, HostPath>;
  }

  /** The sources as the host has them, and the host paths that are never mounted. */
  async view(sources: readonly string[]): Promise<MountSourceView> {
    const { image, mounts } = await this.own();
    const hidden = this.privatePaths(mounts);
    const found = await this.lookUp(image, [...new Set([...sources, ...hidden])]);
    const byReal = new Map(Object.values(found).flatMap((f) => (f.real ? [[f.real, f] as const] : [])));
    const ownFs = this.opts.ownFs ?? nodeMountFs;
    // A path bound into the node's container at the same path is the host's too. Docker Desktop's `/` is its VM, where
    // the Mac's directories have another path (`/host_mnt/Users/…`): there only this shows them.
    const shared = (path: string) =>
      mounts.some(
        (m) =>
          m.Type === 'bind' && m.Destination && m.Source?.endsWith(m.Destination) && pathWithin(path, m.Destination),
      );
    return {
      forbidden: [...new Set(hidden.flatMap((p) => [p, found[p]?.real ?? p]))],
      fs: {
        realpath: async (path) => {
          const f = found[path];
          if (f?.real) return f.real;
          if (shared(path)) {
            const real = await ownFs.realpath(path).catch(() => null);
            if (real && shared(real)) return real;
          }
          if (f?.code && !MISSING.has(f.code)) throw new MountUnreadable(f.code);
          throw new Error('missing');
        },
        isDirectoryOrFile: async (real) => byReal.get(real)?.usable ?? ownFs.isDirectoryOrFile(real),
        entries: async (real) => byReal.get(real)?.logins ?? ownFs.entries(real),
      },
    };
  }
}

/**
 * Presence of the watched sources for the heartbeat: one lookup for all sources asked for together, reused for
 * {@link MOUNT_PRESENCE_TTL_MS}; an older result is still the answer while it is renewed. A lookup that fails keeps
 * the last result, and is undefined (unknown) without one: a Docker hiccup is no missing mount.
 */
export class MountPresence {
  private readonly known = new Map<string, { problem: string | null; at: number }>();
  private batch: { sources: Set<string>; done: Promise<void> } | null = null;
  private readonly pending = new Map<string, Promise<void>>();

  constructor(
    /** The problem of each source (null = present); rejects when they cannot be looked up. */
    private readonly check: (sources: string[]) => Promise<Map<string, string | null>>,
    private readonly log?: (msg: string) => void,
    private readonly now: () => number = Date.now,
  ) {}

  async problem(source: string): Promise<string | null | undefined> {
    const last = this.known.get(source);
    if (last && this.now() - last.at < MOUNT_PRESENCE_TTL_MS) return last.problem;
    const renewed = this.renew(source);
    if (last) return last.problem;
    await renewed;
    return this.known.get(source)?.problem;
  }

  private renew(source: string): Promise<void> {
    const running = this.pending.get(source);
    if (running) return running;
    if (!this.batch) {
      const sources = new Set<string>();
      this.batch = { sources, done: Promise.resolve().then(() => this.run(sources)) };
    }
    this.batch.sources.add(source);
    this.pending.set(source, this.batch.done);
    return this.batch.done;
  }

  private async run(sources: Set<string>): Promise<void> {
    this.batch = null;
    try {
      const problems = await this.check([...sources]);
      const at = this.now();
      for (const [source, problem] of problems) this.known.set(source, { problem, at });
    } catch (err) {
      this.log?.(`node mounts: the sources were not looked up on the host: ${(err as Error).message}`);
    } finally {
      for (const s of sources) this.pending.delete(s);
    }
  }
}
