/**
 * Images the builds inside runs leave without a label (task VM-3077). The run's Docker proxy labels a build's final
 * image only: the classic builder puts `labels` on the last stage, so earlier stages and the steps of a failed build
 * stay unlabelled. The proxy reads their ids from the build's output and holds them for its run; at run end it removes
 * those a run built and no other run holds. One instance per node process, as runs share the daemon's build cache.
 */

/** Short image id (12 hex digits), as the classic builder prints it. */
export type ShortId = string;
export const shortImageId = (id: string): ShortId => id.replace(/^sha256:/, '').slice(0, 12);

export class BuildHolds {
  /** Per image: the runs whose builds used it, and whether a run's build made it (not a base or an older cache hit). */
  private readonly images = new Map<ShortId, { built: boolean; runs: Set<string> }>();

  hold(run: string, id: string, built: boolean): void {
    const key = shortImageId(id);
    const entry = this.images.get(key) ?? { built: false, runs: new Set<string>() };
    entry.built ||= built;
    entry.runs.add(run);
    this.images.set(key, entry);
  }

  /** A live run's build used this image. */
  held(id: string): boolean {
    return this.images.has(shortImageId(id));
  }

  /** What `run` holds, in the order the builds printed it (kept over a node restart, VM-1661). */
  of(run: string): { id: ShortId; built: boolean }[] {
    return [...this.images].filter(([, e]) => e.runs.has(run)).map(([id, e]) => ({ id, built: e.built }));
  }

  /** The run is over: images built in runs that nobody holds any more, newest first (children before parents). */
  release(run: string): ShortId[] {
    const free: ShortId[] = [];
    for (const [id, e] of this.images) {
      if (!e.runs.delete(run) || e.runs.size > 0) continue;
      this.images.delete(id);
      if (e.built) free.push(id);
    }
    return free.reverse();
  }
}

/** The holds of this node process. */
export const nodeBuildHolds = new BuildHolds();

/**
 * Reads the classic builder's answer (JSON lines): `Step 2/6 : RUN …`, ` ---> Using cache`, ` ---> c5d1dd1fb57f`. The
 * id after a FROM line is the base image, the one after "Using cache" an earlier build's.
 */
export class BuildOutputReader {
  private rest = '';
  private base = false;
  private cached = false;
  /** The final image's id, and whether the build failed. */
  imageId: string | undefined;
  failed = false;

  constructor(private readonly onImage: (id: string, built: boolean) => void) {}

  push(text: string): void {
    const lines = (this.rest + text).split('\n');
    this.rest = lines.pop() ?? '';
    for (const l of lines) this.line(l);
  }

  end(): void {
    this.line(this.rest);
    this.rest = '';
  }

  private line(raw: string): void {
    if (!raw.trim()) return;
    let msg: { stream?: unknown; aux?: { ID?: unknown }; error?: unknown };
    try {
      msg = JSON.parse(raw) as typeof msg;
    } catch {
      return;
    }
    if (msg.error !== undefined) this.failed = true;
    if (typeof msg.aux?.ID === 'string') this.imageId = msg.aux.ID;
    if (typeof msg.stream !== 'string') return;
    const step = /^Step \d+\/\d+ : (\S+)/.exec(msg.stream);
    if (step) {
      this.base = step[1]!.toUpperCase() === 'FROM';
      this.cached = false;
    } else if (/^ ---> Using cache\s*$/.test(msg.stream)) this.cached = true;
    else {
      const id = /^ ---> ([0-9a-f]{12})\s*$/.exec(msg.stream)?.[1];
      if (id) this.onImage(id, !this.base && !this.cached);
    }
  }
}
