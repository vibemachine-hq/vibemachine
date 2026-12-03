/**
 * The multi-arch manifest of a node or run image (task VM-456, SPEC §17.40): `<repository>:<version>` pointing at
 * `<version>-<arch>` of every architecture. The master writes it itself through the distribution API (the built-in
 * registry in process) after a node pushed its architecture. The nodes' `docker manifest inspect/create/push` talked
 * to the registry from the CLI inside the node container, which neither trusts the master's CA nor has the daemon's
 * certs.d, and every error counted as "missing" — so the manifest was never created.
 *
 * An architecture's tag is an image manifest, or (BuildKit with provenance) an index of one image plus attestation
 * manifests: its platform entries are taken over, attestations are left out. A lookup that fails is reported as
 * such, never as a missing image.
 */
import { createHash } from 'node:crypto';
import { MANIFEST_ACCEPT, TagLookupError, registryClient, type Fetch } from './tags.js';

export interface ManifestListInput {
  /** `https://host[:port]` of the registry (the built-in one: its in-process origin). */
  origin: string;
  /** `<namespace>/vibemachine` (or `…/vibemachine-run`), lower case. */
  name: string;
  /** The multi-arch tag; each architecture's image is `<version>-<arch>`. */
  version: string;
  arches: string[];
  username: string | null;
  password: string | null;
}

export type ManifestListResult =
  { status: 'pushed'; digest: string; reason: null } | { status: 'skipped' | 'failed'; digest: null; reason: string };

/** Moving aliases (task VM-533): `<name>:<from>` copied as each tag of `to` (the same manifest bytes, same digest). */
export interface RetagInput {
  origin: string;
  name: string;
  from: string;
  to: string[];
  username: string | null;
  password: string | null;
}

export type RetagResult = { status: 'pushed'; reason: null } | { status: 'skipped' | 'failed'; reason: string };

export interface RegistryManifestLists {
  /** Writes `<name>:<version>` when every architecture is there; never throws for registry answers. */
  push(input: ManifestListInput): Promise<ManifestListResult>;
  /** Points the tags of `to` at the manifest of `from`; never throws for registry answers. Optional for fakes. */
  retag?(input: RetagInput): Promise<RetagResult>;
}

const DOCKER_IMAGE = 'application/vnd.docker.distribution.manifest.v2+json';
const DOCKER_LIST = 'application/vnd.docker.distribution.manifest.list.v2+json';
const OCI_INDEX = 'application/vnd.oci.image.index.v1+json';
const isIndex = (t: string) => t === DOCKER_LIST || t === OCI_INDEX;

interface Descriptor {
  mediaType: string;
  digest: string;
  size: number;
  platform: { architecture: string; os: string; variant?: string };
}

interface Fetched {
  mediaType: string;
  digest: string;
  size: number;
  bytes: Uint8Array;
  body: { mediaType?: string; manifests?: Partial<Descriptor & { annotations: Record<string, string> }>[] };
}

export function httpManifestLists(opts: { fetch?: Fetch; timeoutMs?: number } = {}): RegistryManifestLists {
  const request = registryClient(opts);
  const scrub = (text: string, password: string | null) => (password ? text.split(password).join('***') : text);

  const get = async (
    input: Pick<ManifestListInput, 'origin' | 'name' | 'username' | 'password'>,
    tag: string,
  ): Promise<Fetched | null> => {
    const res = await request({
      url: `${input.origin}/v2/${input.name}/manifests/${encodeURIComponent(tag)}`,
      headers: { accept: MANIFEST_ACCEPT },
      name: input.name,
      actions: 'pull,push',
      username: input.username,
      password: input.password,
    });
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new TagLookupError(
        res.status === 401 || res.status === 403 ? 'unauthorized' : 'failed',
        `the registry answered ${res.status} for ${tag}`,
      );
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    let body: Fetched['body'];
    try {
      body = JSON.parse(Buffer.from(bytes).toString('utf8')) as Fetched['body'];
    } catch {
      throw new TagLookupError('failed', `the manifest of ${tag} is not JSON`);
    }
    const header = res.headers.get('content-type')?.split(';')[0]?.trim();
    const mediaType = body.mediaType ?? header ?? DOCKER_IMAGE;
    const digest =
      res.headers.get('docker-content-digest') ?? `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    return { mediaType, digest, size: bytes.length, bytes, body };
  };

  /** The platform entries one architecture contributes. */
  const entries = (arch: string, m: Fetched): Descriptor[] => {
    if (!isIndex(m.mediaType)) {
      return [
        { mediaType: m.mediaType, digest: m.digest, size: m.size, platform: { architecture: arch, os: 'linux' } },
      ];
    }
    return (m.body.manifests ?? [])
      .filter(
        (d) =>
          d.platform?.architecture === arch &&
          d.platform.os !== 'unknown' &&
          !d.annotations?.['vnd.docker.reference.type'] &&
          typeof d.digest === 'string' &&
          typeof d.size === 'number' &&
          typeof d.mediaType === 'string',
      )
      .map((d) => ({
        mediaType: d.mediaType!,
        digest: d.digest!,
        size: d.size!,
        platform: {
          architecture: arch,
          os: d.platform!.os ?? 'linux',
          ...(d.platform!.variant ? { variant: d.platform!.variant } : {}),
        },
      }));
  };

  const put = async (input: RetagInput, tag: string, mediaType: string, body: Uint8Array): Promise<string | null> => {
    const res = await request({
      url: `${input.origin}/v2/${input.name}/manifests/${encodeURIComponent(tag)}`,
      method: 'PUT',
      headers: { 'content-type': mediaType },
      body,
      name: input.name,
      actions: 'pull,push',
      username: input.username,
      password: input.password,
    });
    if (res.ok) {
      await res.body?.cancel();
      return null;
    }
    const text = (await res.text().catch(() => '')).slice(0, 500);
    return `the registry refused ${tag} (${res.status})${text ? `: ${text}` : ''}`;
  };

  return {
    async retag(input) {
      try {
        const m = await get(input, input.from);
        if (!m) return { status: 'skipped', reason: `${input.from} is not in the registry` };
        for (const tag of input.to) {
          const refused = await put(input, tag, m.mediaType, m.bytes);
          if (refused) return { status: 'failed', reason: scrub(refused, input.password) };
        }
        return { status: 'pushed', reason: null };
      } catch (err) {
        const message = err instanceof TagLookupError ? err.message : `lookup failed: ${(err as Error).message}`;
        return { status: 'failed', reason: scrub(message, input.password) };
      }
    },
    async push(input) {
      const arches = [...new Set(input.arches)].sort();
      try {
        const found = await Promise.all(arches.map((a) => get(input, `${input.version}-${a}`)));
        const missing = arches.filter((_, i) => !found[i]);
        if (missing.length) {
          return {
            status: 'skipped',
            digest: null,
            reason: `no image for ${missing.join(', ')} in the registry yet (build it on a node of that architecture)`,
          };
        }
        const manifests = arches.flatMap((a, i) => entries(a, found[i]!));
        const empty = arches.filter((a) => !manifests.some((m) => m.platform.architecture === a));
        if (empty.length) {
          return {
            status: 'failed',
            digest: null,
            reason: `the image of ${empty.join(', ')} names no platform manifest for that architecture`,
          };
        }
        const mediaType = manifests.every((m) => m.mediaType === DOCKER_IMAGE) ? DOCKER_LIST : OCI_INDEX;
        const body = Buffer.from(JSON.stringify({ schemaVersion: 2, mediaType, manifests }));
        const res = await request({
          url: `${input.origin}/v2/${input.name}/manifests/${encodeURIComponent(input.version)}`,
          method: 'PUT',
          headers: { 'content-type': mediaType },
          body,
          name: input.name,
          actions: 'pull,push',
          username: input.username,
          password: input.password,
        });
        if (!res.ok) {
          const text = (await res.text().catch(() => '')).slice(0, 500);
          return {
            status: 'failed',
            digest: null,
            reason: scrub(
              `the registry refused the manifest (${res.status})${text ? `: ${text}` : ''}`,
              input.password,
            ),
          };
        }
        await res.body?.cancel();
        const digest =
          res.headers.get('docker-content-digest') ?? `sha256:${createHash('sha256').update(body).digest('hex')}`;
        return { status: 'pushed', digest, reason: null };
      } catch (err) {
        const message = err instanceof TagLookupError ? err.message : `lookup failed: ${(err as Error).message}`;
        return { status: 'failed', digest: null, reason: scrub(message, input.password) };
      }
    },
  };
}
