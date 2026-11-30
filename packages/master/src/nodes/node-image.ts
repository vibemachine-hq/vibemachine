/**
 * The node image for provisioned machines without a registry (task 514, SPEC §17.36): the master serves `docker save`
 * of its own node image (`VIBEM_NODE_IMAGE`, default `vibemachine:dev`) from the local Docker daemon over the pinned
 * internal TLS at `GET /bootstrap/node-image/<arch>`, with the machine's single-use node join token as the credential
 * (not used up: the node joins with it afterwards). The node-service script loads it when the machine lacks the image.
 * Only the daemon's own architecture is available; a machine of another architecture builds the image itself from
 * the source at the master's version ({@link nodeImageBuildSource}, task VM-181).
 */
import { existsSync } from 'node:fs';
import type { Readable } from 'node:stream';
import { DockerEngine } from '@vibem/node';
import { loadBuildInfo, type BuildInfo } from '../build-info.js';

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

/** The public VibeMachine repo (README): what a machine builds the node image from by default (task VM-181). */
export const NODE_SOURCE_REPO = 'https://github.com/vibemachine-hq/vibemachine.git';

/**
 * Where a provisioned machine builds the node image itself when the master has none for its architecture (task
 * VM-181): `VIBEM_NODE_SOURCE_REPO` (default the public repo; `off` disables) at the master's commit, then at its
 * version tag. Null without a repo or a ref (sources without a build stamp still try the version tag).
 */
export function nodeImageBuildSource(
  env: Record<string, string | undefined>,
  build: Pick<BuildInfo, 'commit' | 'version'> = loadBuildInfo(env),
): { repo: string; refs: string[] } | null {
  const raw = env.VIBEM_NODE_SOURCE_REPO?.trim();
  if (raw === 'off') return null;
  const repo = raw || NODE_SOURCE_REPO;
  const refs = [build.commit, build.version ? `v${build.version}` : null].filter(
    (r): r is string => typeof r === 'string' && /^[A-Za-z0-9._/-]{1,100}$/.test(r),
  );
  return refs.length ? { repo, refs } : null;
}
