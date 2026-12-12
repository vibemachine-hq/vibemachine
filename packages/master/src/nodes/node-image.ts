/**
 * The node image for provisioned machines without a registry (task 514, SPEC §17.36): the master serves `docker save`
 * of its own node image (`VIBEM_NODE_IMAGE`, default `vibemachine:dev`) from the local Docker daemon over the pinned
 * internal TLS at `GET /bootstrap/node-image/<arch>`, with the machine's single-use node join token as the credential
 * (not used up: the node joins with it afterwards). The node-service script loads it when the machine lacks the image.
 * Only the daemon's own architecture is available; a machine of another architecture pulls its image from the
 * registry or from the published image the master runs (VM-1581) — it never builds it itself (VM-181).
 */
import { existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { DockerEngine } from '@vibem/node';

export interface NodeImageSource {
  /** The image's architecture on this host, or null when it is not there. */
  arch(name: string): Promise<string | null>;
  /** The image as a `docker save` tar stream. */
  save(name: string): Promise<Readable>;
}

/** The local Docker daemon, when this master can reach one (master+node, socket mounted). */
export function dockerNodeImageSource(engine?: DockerEngine): NodeImageSource | undefined {
  const docker = engine ?? new DockerEngine();
  if (!engine && !existsSync(docker.socketPath)) return undefined;
  return { arch: (name) => docker.imageArch(name), save: (name) => docker.imageSave(name) };
}

/** `uname -m` / Docker spellings → the bootstrap's `amd64` / `arm64`. */
export function normalArch(arch: string): string {
  const a = arch.trim().toLowerCase();
  if (a === 'x86_64' || a === 'x64') return 'amd64';
  if (a === 'aarch64' || a === 'arm64v8') return 'arm64';
  return a;
}
