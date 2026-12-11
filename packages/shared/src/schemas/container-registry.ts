/**
 * Container registry test (task VM-206, SPEC §17.40): `POST /registry/test` asks a node to log in to the effective
 * registry, push a tiny image and pull it back. The result lists the three steps and a verdict; it never carries a
 * credential.
 */
import { z } from 'zod';
import { REGISTRY_KINDS } from '../config/enums.js';
import { named } from './registry.js';

export const REGISTRY_TEST_STEPS = ['login', 'push', 'pull'] as const;
export type RegistryTestStep = (typeof REGISTRY_TEST_STEPS)[number];

/** ok · login_failed (credentials refused) · push_denied (no write access) · unreachable · failed (anything else). */
/**
 * `insecure_registry` (task VM-291): the registry answers plain HTTP and this Docker daemon refuses it — the daemon of
 * every machine that logs in, pushes or pulls needs it in `insecure-registries` (or the registry needs TLS).
 */
export const REGISTRY_TEST_VERDICTS = [
  'ok',
  'login_failed',
  'push_denied',
  'unreachable',
  'insecure_registry',
  'failed',
] as const;
export type RegistryTestVerdict = (typeof REGISTRY_TEST_VERDICTS)[number];

export const RegistryTestStepResult = named(
  'RegistryTestStepResult',
  z.object({
    step: z.enum(REGISTRY_TEST_STEPS),
    /** ok, failed, or skipped after an earlier failure. */
    status: z.enum(['ok', 'failed', 'skipped']),
    ms: z.int().min(0).nullable(),
    /** What went wrong (the tool's message, credentials removed); null when ok or skipped. */
    error: z.string().max(2000).nullable(),
  }),
);
export type RegistryTestStepResult = z.infer<typeof RegistryTestStepResult>;

/** What a node reports for `registry.test` (protocol 29). */
export const NodeRegistryTestResult = z.object({
  verdict: z.enum(REGISTRY_TEST_VERDICTS),
  steps: z.array(RegistryTestStepResult).max(3),
});
export type NodeRegistryTestResult = z.infer<typeof NodeRegistryTestResult>;

/** `POST /registry/test`: the effective registry of a project (or the platform's), through a node. */
export const RegistryTestRequest = named(
  'RegistryTestRequest',
  z.strictObject({
    /** Project id or slug: test its effective registry (project override); absent = the platform setting. */
    project: z.string().min(1).max(100).optional(),
    /** Node id or name to test through; absent = the first connected node (the master's own first). */
    node: z.string().min(1).max(100).optional(),
  }),
);
export type RegistryTestRequest = z.infer<typeof RegistryTestRequest>;

export const RegistryTestResult = named(
  'RegistryTestResult',
  z.object({
    verdict: z.enum(REGISTRY_TEST_VERDICTS),
    steps: z.array(RegistryTestStepResult),
    kind: z.enum(REGISTRY_KINDS),
    /** Registry host, e.g. `gitea.example.com` or `ghcr.io`. */
    registry: z.string(),
    /** The test image, e.g. `gitea.example.com/vibemachine/vibem-registry-test:latest`. */
    image: z.string(),
    username: z.string(),
    /** Where the effective setting comes from. */
    source: z.enum(['default', 'global', 'project']),
    node_id: z.string(),
    node_name: z.string(),
    at: z.string(),
    ms: z.int().min(0),
  }),
);
export type RegistryTestResult = z.infer<typeof RegistryTestResult>;

/**
 * `POST /nodes/:id/image-build` (task VM-277): build the node image `images/vibemachine` natively on the node from the
 * master's own build context and push `<registry>/<ns>/vibemachine:<version>-<arch>` to the platform registry.
 */
export const NodeImageBuildRequest = named(
  'NodeImageBuildRequest',
  z.strictObject({
    /** Push the image (default true); false only builds and tags it on the node. */
    push: z.boolean().optional(),
    /**
     * Also push the multi-arch manifest `<version>` when the images of every architecture in `arches` are in the
     * registry (default true; skipped with a reason otherwise).
     */
    manifest: z.boolean().optional(),
    /** Architectures the manifest needs (default `amd64`, `arm64`). */
    arches: z
      .array(z.string().regex(/^[a-z0-9]{1,20}$/))
      .min(1)
      .max(8)
      .optional(),
    /**
     * `run` (task VM-298): build the master's run image instead (`images/vibemachine-run`, pushed as
     * `<registry>/<ns>/vibemachine-run:<tag of the master's VIBEM_RUN_IMAGE>-<arch>`, manifest `<tag>`); default `node`.
     */
    target: z.enum(['node', 'run']).optional(),
  }),
);
export type NodeImageBuildRequest = z.infer<typeof NodeImageBuildRequest>;

/** What a node reports for `image.build` (protocol 30, task VM-277); also the job's result. */
export const NodeImageBuildResult = z.object({
  /** The full reference built, `<registry>/<ns>/vibemachine:<version>-<arch>`. */
  image: z.string().max(500),
  /** The node's architecture (`amd64`, `arm64`, …). */
  arch: z.string().max(20),
  pushed: z.boolean(),
  /** The pushed digest (`sha256:…`), null when not pushed or not reported. */
  digest: z.string().max(100).nullable(),
  /** The multi-arch manifest: pushed, skipped (with the reason) or not asked. */
  manifest: z.object({
    status: z.enum(['pushed', 'skipped', 'not_requested', 'failed']),
    image: z.string().max(500).nullable(),
    reason: z.string().max(2000).nullable(),
  }),
  build_ms: z.int().min(0),
  push_ms: z.int().min(0).nullable(),
});
export type NodeImageBuildResult = z.infer<typeof NodeImageBuildResult>;

/** State of one node image tag in the registry (task VM-279). */
export const NODE_IMAGE_STATES = ['current', 'older', 'missing', 'building', 'failed', 'unknown'] as const;
export type NodeImageState = (typeof NODE_IMAGE_STATES)[number];

/** The latest `node.image_build` job of an architecture (task VM-279). */
export const NodeImageJobRef = z.object({
  id: z.string(),
  status: z.string(),
  node_id: z.string().nullable(),
  node_name: z.string().nullable(),
  created_at: z.string(),
  ended_at: z.string().nullable(),
  error: z.string().nullable(),
});
export type NodeImageJobRef = z.infer<typeof NodeImageJobRef>;

/**
 * `GET /registry/node-images` (task VM-279, part 3 of VM-269): the node image of every architecture (amd64, arm64 and
 * those of joined nodes) for this master's version, looked up in the platform registry, with the latest build job.
 * `configured: false` (with the 409 reason of the setting) when there is no usable registry setting.
 */
export const NodeImagesStatus = named(
  'NodeImagesStatus',
  z.object({
    configured: z.boolean(),
    /** The platform registry's kind when configured (`builtin` offers the owner's build line, VM-292). */
    kind: z.enum(REGISTRY_KINDS).nullable().optional(),
    /** Why the setting is not usable (`not_configured`, `incomplete`, `no_gitea_provider`), null when configured. */
    reason: z.string().nullable(),
    message: z.string().nullable(),
    /**
     * The tag stem looked up (task VM-533): `<version>-<short sha>` of the master's build, the bare version when the
     * master has no commit (built from sources: then nothing is `current`), `<instance>-<sha>` for the run image.
     */
    version: z.string(),
    /** The master's build identity `<version>+<short sha>` (VM-533); absent from older masters. */
    build: z.string().optional(),
    /** `<registry>/<ns>/vibemachine`, null when not configured. */
    repository: z.string().nullable(),
    /**
     * The multi-arch tag `<version>-<short sha>`: current, older (only the moving `<version>` alias is there, from
     * another build), missing or unknown (lookup failed).
     */
    manifest: z.object({
      image: z.string().nullable(),
      state: z.enum(NODE_IMAGE_STATES),
      error: z.string().nullable(),
    }),
    arches: z.array(
      z.object({
        arch: z.string(),
        /**
         * `<repository>:<version>-<short sha>-<arch>` (the master's build, VM-533); for `older` the moving alias
         * `<repository>:<version>-<arch>` that was found; null when not configured.
         */
        image: z.string().nullable(),
        /**
         * current (the image of the master's own commit is in the registry) · older (only the moving alias
         * `<version>-<arch>` is there, from another build: `commit`; never current, VM-533) · building (a build job of
         * a node of this arch is queued or running) · failed (missing and the latest build failed) · missing · unknown
         * (the lookup failed: `error`).
         */
        state: z.enum(NODE_IMAGE_STATES),
        /**
         * The commit (short) the found image was built from: the master's for `current`; for `older` from the build job
         * that pushed the same digest, null when unknown. Absent from older masters.
         */
        commit: z.string().nullable().optional(),
        digest: z.string().nullable(),
        /** Compressed size (config + layers) from the manifest; null when unknown. */
        size_bytes: z.number().nullable(),
        error: z.string().nullable(),
        /** Node name of the latest successful build of this tag, null when unknown. */
        built_on: z.string().nullable(),
        built_at: z.string().nullable(),
        /** The latest build job of a node of this architecture (any version), null without one. */
        job: NodeImageJobRef.nullable(),
        /** Joined nodes of this architecture (normalised: aarch64 → arm64, x86_64 → amd64): build candidates. */
        nodes: z.array(z.object({ id: z.string(), name: z.string() })),
      }),
    ),
  }),
);
export type NodeImagesStatus = z.infer<typeof NodeImagesStatus>;

/**
 * Prebuild of the master's node and run images for every joined architecture (task VM-553): what one pass found per
 * target and architecture. `queued` = a build job was queued now; `building` = one is active; `present` = the tag is in
 * the registry; `waiting` = every builder of the arch is busy (a later pass queues it); `no_builder` = no connected node
 * of the arch can build it; `failed` = the prebuild failed (retried once, 30 min later); `unknown` = the registry
 * lookup or the setting failed (`reason`).
 */
export const NODE_IMAGE_PREBUILD_STATES = [
  'queued',
  'building',
  'present',
  'waiting',
  'no_builder',
  'failed',
  'unknown',
] as const;
export const NodeImagePrebuildItem = z.object({
  target: z.enum(['node', 'run']),
  arch: z.string().max(20),
  /** `vibemachine:<version>-<short sha>-<arch>` or `vibemachine-run:<tag>-<arch>` (without the registry). */
  image: z.string().max(300),
  state: z.enum(NODE_IMAGE_PREBUILD_STATES),
  job_id: z.string().nullable(),
  node_name: z.string().nullable(),
  reason: z.string().max(2000).nullable(),
});
export type NodeImagePrebuildItem = z.infer<typeof NodeImagePrebuildItem>;

export const NodeImagePrebuildResult = named(
  'NodeImagePrebuildResult',
  z.object({
    /** `registry.prebuild_node_images`: the master also runs a pass after it starts and every 10 min. */
    automatic: z.boolean(),
    /** Why nothing was looked at (no build commit); null when the pass ran. */
    skipped: z.string().nullable(),
    items: z.array(NodeImagePrebuildItem),
  }),
);
export type NodeImagePrebuildResult = z.infer<typeof NodeImagePrebuildResult>;

/** First protocol whose nodes keep `VIBEM_REGISTRY_AUTH` node-only (task VM-208). */
export const REGISTRY_IMAGES_PROTOCOL = 31;

/**
 * Node-only session env variable (task VM-208): the project's registry access as JSON {@link RegistryAccess}. The
 * master adds it to the session env of deployments and Docker runs (VM-298/VM-302); the node strips it before any
 * container starts and uses it itself: project run images are pulled before a build and pushed after it, and the
 * deploy-target Docker socket logs pushes and pulls of the project's images in. The credential never enters a
 * container.
 */
export const REGISTRY_AUTH_ENV = 'VIBEM_REGISTRY_AUTH';

/** A project's images in the registry: `<registry>/<namespace>/<project>-<image>:<tag>` and the credential. */
export const RegistryAccess = z.object({
  /** Registry host (and port), e.g. `gitea.example.com`. */
  registry: z.string().min(1).max(300),
  /** `<registry>/<namespace>/<project>-` in lower case: the project's images are `<prefix><image>:<tag>`. */
  prefix: z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,399}-$/),
  /** The run base image pinned to the master's version: `<registry>/<namespace>/vibemachine-run:<version>`. */
  base_image: z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,399}$/),
  username: z.string().min(1).max(200),
  password: z.string().min(1).max(10_000),
});
export type RegistryAccess = z.infer<typeof RegistryAccess>;

/** `<registry>/<namespace>/<project>-` of a project's images (lower case, task VM-208). */
export function registryImagePrefix(registry: string, namespace: string, project: string): string {
  return `${registry}/${namespace}/${project}-`.toLowerCase();
}

/** The run base image in the registry, pinned to a master version (task VM-208, absorbed VM-63). */
export function registryBaseImage(registry: string, namespace: string, version: string): string {
  return `${registry}/${namespace}/vibemachine-run:${version}`.toLowerCase();
}

/** Parses {@link REGISTRY_AUTH_ENV} from a session env; undefined when absent or malformed. */
export function registryAccessOf(env: Readonly<Record<string, string>>): RegistryAccess | undefined {
  const raw = env[REGISTRY_AUTH_ENV];
  if (!raw) return undefined;
  try {
    const parsed = RegistryAccess.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a node pulls a run image it lacks (task VM-298): `<registry>/<namespace>/<name>:<tag>` from the image's last
 * path segment (`vibemachine-run:prod-<sha>` → `<registry>/<namespace>/vibemachine-run:prod-<sha>`; no tag = latest).
 */
export function registryRunImageRef(access: Pick<RegistryAccess, 'base_image'>, image: string): string {
  const namespace = access.base_image.slice(0, access.base_image.lastIndexOf('/') + 1);
  const name = image.replace(/@.*$/, '').split('/').at(-1) ?? image;
  return `${namespace}${/:[^:]+$/.test(name) ? name : `${name}:latest`}`.toLowerCase();
}

/**
 * Whether an image of a node's inventory is the image `ref` names (task VM-1578). A ref pinned by digest
 * (`ghcr.io/x/vibemachine-run:v1.2.3@sha256:<hex>`, task VM-62) is never a Docker RepoTag: it matches an image whose
 * RepoDigests carry that digest. A node older than VM-1578 reports no digests: then its tag part (`…:v1.2.3`) is
 * matched. A plain ref (`vibemachine-run:prod-<sha>`, `reg:5000/vibemachine-run:dev`) matches a RepoTag.
 */
export function imageMatchesRef(
  image: { tags: readonly string[]; digests?: readonly string[] | null },
  ref: string,
): boolean {
  const trimmed = ref.trim();
  const pin = /^(.*)@(sha256:[0-9a-f]{64})$/.exec(trimmed);
  if (!pin) return image.tags.includes(trimmed);
  const [, named, digest] = pin;
  if (image.digests) return image.digests.some((d) => d.endsWith(`@${digest}`));
  return !!named && image.tags.includes(named);
}

/** Where VibeMachine's release images are published (task VM-61). */
export const PUBLISHED_IMAGE_REGISTRY = 'ghcr.io/vibemachine-hq';

/**
 * The tag of an image reference (task VM-62): `ghcr.io/vibemachine-hq/vibemachine:v0.5.0` and the same pinned by
 * digest (`…:v0.5.0@sha256:<hex>`) → `v0.5.0`; `localhost:5000/vibemachine:dev` → `dev`. Null without a tag
 * (`vibemachine`, `…@sha256:<hex>` alone).
 */
export function imageTag(image: string | null | undefined): string | null {
  const ref = image?.trim().replace(/@.*$/, '');
  if (!ref) return null;
  const at = ref.lastIndexOf(':');
  return at > ref.lastIndexOf('/') ? ref.slice(at + 1) || null : null;
}

/**
 * A published image (task VM-1333): `<host>/<path>/<name>:<tag>` whose first segment is a registry host (a dot or a
 * port, or `localhost`), e.g. `ghcr.io/vibemachine-hq/vibemachine:v0.5.0` — pullable by any node without the
 * master's platform registry. A release pinned by digest (`…:v0.5.0@sha256:<hex>`, task VM-62) keeps its tag and its
 * digest (`ref` is the whole reference, so a pull gets exactly that image). Null for a local name (`vibemachine:dev`,
 * `vibemachine-run:prod-<sha>`), an image without a tag or pinned by digest only.
 */
export function publishedImage(
  image: string | null | undefined,
): { registry: string; name: string; tag: string; ref: string; digest: string | null } | null {
  const ref = image?.trim();
  if (!ref) return null;
  const pin = /^([^@]+)@(sha256:[0-9a-f]{64})$/.exec(ref);
  if (ref.includes('@') && !pin) return null;
  const named = pin ? pin[1]! : ref;
  const slash = named.indexOf('/');
  if (slash <= 0) return null;
  const host = named.slice(0, slash);
  if (!host.includes('.') && !host.includes(':') && host !== 'localhost') return null;
  const m = /^(.*\/([^/:]+)):([^/:]+)$/.exec(named);
  if (!m) return null;
  return { registry: host, name: m[2]!, tag: m[3]!, ref, digest: pin ? pin[2]! : null };
}

/** Versions of each image the registry cleanup keeps (task VM-317): current + previous. */
export const REGISTRY_KEEP_DEFAULT = 2;

/** One version of a project image in the registry: a manifest digest with its tags (task VM-317). */
export const RegistryImageVersion = named(
  'RegistryImageVersion',
  z.object({
    /** `<namespace>/<project>-<image>`. */
    repository: z.string(),
    digest: z.string(),
    tags: z.array(z.string()),
    /** Compressed size (config + layers); null when the registry did not say. */
    size_bytes: z.number().nullable(),
    /** The image config's creation time; null when unknown (sorted last). */
    created: z.string().nullable(),
  }),
);
export type RegistryImageVersion = z.infer<typeof RegistryImageVersion>;

/** `GET /registry/usage` (task VM-317): what the project images take in the registry and what is beyond the policy. */
export const RegistryUsage = named(
  'RegistryUsage',
  z.object({
    configured: z.boolean(),
    /** Why there is nothing to measure (`not_configured`, `incomplete`, `credentials_missing`, …), else null. */
    reason: z.string().nullable(),
    message: z.string().nullable(),
    /** Versions kept per image by the scheduled cleanup. */
    keep: z.int(),
    projects: z.array(
      z.object({
        project_id: z.string(),
        slug: z.string(),
        name: z.string(),
        /** Registry host the project's images go to. */
        registry: z.string(),
        images: z.int(),
        versions: z.int(),
        size_bytes: z.number(),
        /** Versions the cleanup would delete (beyond `keep` per image) and their size. */
        beyond_policy: z.int(),
        beyond_policy_bytes: z.number(),
      }),
    ),
    total_bytes: z.number(),
    checked_at: z.string(),
    /** A failed measurement (unreachable, unauthorized); the projects measured before it stay listed. */
    error: z.string().nullable(),
    /** The latest `registry.cleanup` job, null without one. */
    last_cleanup: z
      .object({
        id: z.string(),
        status: z.string(),
        created_at: z.string(),
        ended_at: z.string().nullable(),
        error: z.string().nullable(),
        deleted: z.int().nullable(),
        freed_bytes: z.number().nullable(),
      })
      .nullable(),
    /**
     * Disk use of the built-in registry's store (every image, the platform's too; VM-292). VM-388: null unless the
     * platform registry is the built-in one or the store still holds data from before (`in_use: false`).
     */
    builtin: z.object({ bytes: z.number(), blobs: z.int(), in_use: z.boolean().optional() }).nullable().optional(),
  }),
);
export type RegistryUsage = z.infer<typeof RegistryUsage>;

/**
 * `POST /registry/cleanup` (task VM-317): delete project image versions beyond `keep` per image as a job. `keep` below
 * the policy (2) deletes the previous version too (no rollback): the master answers 409 `confirmation_required` with
 * the preview unless `confirm_prune` is true.
 */
export const RegistryCleanupRequest = named(
  'RegistryCleanupRequest',
  z.strictObject({
    keep: z.int().min(0).max(50).optional(),
    dry_run: z.boolean().optional(),
    /** Only this project (id or slug). */
    project: z.string().min(1).max(100).optional(),
    confirm_prune: z.boolean().optional(),
  }),
);
export type RegistryCleanupRequest = z.infer<typeof RegistryCleanupRequest>;

/** Result of a `registry.cleanup` job (task VM-317). */
export const RegistryCleanupResult = z.object({
  keep: z.int(),
  dry_run: z.boolean(),
  deleted: z.array(RegistryImageVersion),
  failed: z.array(z.object({ repository: z.string(), digest: z.string(), error: z.string() })),
  freed_bytes: z.number(),
  /** The registry cannot delete (no `DELETE /v2/…/manifests`, e.g. GHCR): nothing was removed. */
  unsupported: z.boolean(),
  /** Bytes the built-in registry's garbage collection freed after the deletes (VM-292); absent elsewhere. */
  gc_bytes: z.number().optional(),
});
export type RegistryCleanupResult = z.infer<typeof RegistryCleanupResult>;

/**
 * `POST /registry/node-image-bootstrap` (task VM-292): an owner-run line that builds the node image natively on a
 * machine that is not a node (e.g. the first amd64 one) and pushes it into the built-in registry.
 */
export const NodeImageBootstrapRequest = named('NodeImageBootstrapRequest', z.strictObject({}));
export type NodeImageBootstrapRequest = z.infer<typeof NodeImageBootstrapRequest>;

export const NodeImageBootstrap = named(
  'NodeImageBootstrap',
  z.object({
    /** `curl -fsSL http://<master>/bootstrap/build-node-image/<token> | sudo sh`. */
    command: z.string(),
    url: z.string(),
    /** The repository it pushes to; the tag is `<version>-<arch of the machine>`. */
    image: z.string(),
    version: z.string(),
    expires_at: z.string(),
    /** The CA fingerprint the script checks before it trusts the master. */
    ca_fingerprint: z.string(),
  }),
);
export type NodeImageBootstrap = z.infer<typeof NodeImageBootstrap>;
