/**
 * Container registry test (task VM-206, SPEC §17.40): `POST /registry/test` asks a node to log in to the effective
 * registry, push a tiny image and pull it back. The result lists the three steps and a verdict; it never carries a
 * credential.
 */
import { z } from 'zod';
import { REGISTRY_KINDS } from '../config/schema.js';
import { named } from './registry.js';

export const REGISTRY_TEST_STEPS = ['login', 'push', 'pull'] as const;
export type RegistryTestStep = (typeof REGISTRY_TEST_STEPS)[number];

/** ok · login_failed (credentials refused) · push_denied (no write access) · unreachable · failed (anything else). */
export const REGISTRY_TEST_VERDICTS = ['ok', 'login_failed', 'push_denied', 'unreachable', 'failed'] as const;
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
