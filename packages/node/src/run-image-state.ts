/**
 * The run image the node's helper containers use (task VM-314): tool installs, conformance and limits probes, logins,
 * nix, browser sessions, MCP checks and the OS update check. They used the node's own `VIBEM_RUN_IMAGE` (default
 * `vibemachine-run:latest`), which a node of another architecture than the master's may not have ("No such image" on
 * an amd64 node of an arm64 master). Runs resolve the master's run image (`run.start.master_image`, pulled from the
 * registry when needed, VM-298); the last image a run resolved without a warning is remembered here — in the data dir
 * too, so a restarted node keeps it — and helpers use it, the node's own image only until a run resolved one.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** A Docker image reference as runs resolve it; anything else in the file is ignored. */
const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,499}$/;

export class RunImageState {
  private last: string | null = null;

  constructor(
    /** The node's own run image (`VIBEM_RUN_IMAGE`, default `vibemachine-run:latest`). */
    readonly own: string,
    /** Where the last resolved image is kept across restarts; none = memory only. */
    private readonly file?: string,
    private readonly log?: (msg: string) => void,
  ) {
    if (!file) return;
    try {
      const saved = readFileSync(file, 'utf8').trim();
      if (IMAGE_RE.test(saved)) this.last = saved;
    } catch {
      // first start: nothing saved
    }
  }

  /** The image helper containers start on. */
  current(): string {
    return this.last ?? this.own;
  }

  /** A run resolved `image` without a warning: helpers use it from now on. */
  resolved(image: string): void {
    if (!IMAGE_RE.test(image) || image === this.current()) return;
    this.last = image;
    this.log?.(`run image for helper containers: ${image}`);
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(`${this.file}.tmp`, `${image}\n`);
      renameSync(`${this.file}.tmp`, this.file);
    } catch (err) {
      this.log?.(`could not save the run image: ${(err as Error).message}`);
    }
  }
}
