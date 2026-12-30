/**
 * Builds of a project (SPEC §17.47, task VM-3139): a file artifact or a registry image recorded as a build of a named
 * package, with its version, commit, tasks, test state, channel and where it is installed. General for any kind of
 * package: an app file, an archive, an installer, a container image, a library.
 */
import { z } from 'zod';
import { listQuery } from '../api/list.js';
import { Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

export const BUILD_TEST_STATES = ['unknown', 'passed', 'failed'] as const;
export const BuildTestState = named('BuildTestState', z.enum(BUILD_TEST_STATES));
export type BuildTestState = z.infer<typeof BuildTestState>;

/** What a build is installed on; `device` names a test device, `node` a node, both checked against the registry. */
export const BUILD_TARGET_KINDS = ['device', 'node', 'server', 'deploy_target', 'other'] as const;
export const BuildTargetKind = named('BuildTargetKind', z.enum(BUILD_TARGET_KINDS));
export type BuildTargetKind = z.infer<typeof BuildTargetKind>;

export const BUILD_DEFAULT_CHANNEL = 'test';

/** Letters of any case, as package names have them: `com.example.app`, `@scope/lib`, `my-app`. */
export const BuildPackage = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9@][A-Za-z0-9._@/+-]*$/, 'letters, digits and ._@/+-');
/** `stable`, `test` or any name. */
export const BuildChannel = z
  .string()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9._-]*$/, 'lower-case letters, digits and ._-');
const Commit = z.string().regex(/^[0-9a-f]{7,64}$/, 'a commit hash (7 to 64 hex digits)');
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/, 'sha256:<64 hex digits>');
const ImageRef = z
  .string()
  .min(1)
  .max(500)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:/@-]*$/, 'an image reference');
const Text = z.string().max(4000);
const Label = z.string().trim().min(1).max(100);

export const BUILD_FORMATS = ['apk', 'npm', 'wheel', 'sdist', 'deb'] as const;
/** What the file says about itself (task VM-3141): read, not verified — a signature is named, never checked. */
export const BuildFacts = named(
  'BuildFacts',
  z.object({
    format: z.enum(BUILD_FORMATS),
    /** The package's own name (`com.example.app`, `@scope/lib`). */
    name: z.string().nullable(),
    version: z.string().nullable(),
    /** APK: what Android compares on an update. */
    version_code: z.int().min(0).optional(),
    min_sdk: z.int().min(0).optional(),
    /** APK: processors it has native code for; empty = runs on all. */
    abis: z.array(z.string()).optional(),
    /** APK: sha256 (hex) of each signer's certificate, as `apksigner verify --print-certs` shows it. */
    signers: z.array(z.string()).optional(),
    /** Debian architecture, or the platform tags of a wheel. */
    architecture: z.string().optional(),
    /** Runtime it asks for: `node >=18`, `python >=3.9`. */
    requires: z.string().optional(),
  }),
);
export type BuildFacts = z.infer<typeof BuildFacts>;

export const BuildInstall = named(
  'BuildInstall',
  z.object({
    id: Ulid,
    build_id: Ulid,
    kind: BuildTargetKind,
    target: z.string(),
    note: z.string(),
    at: Timestamp,
    by: z.string(),
    /** The pipeline run that recorded it (VM-3142). */
    pipeline_run_id: Ulid.nullable(),
    /** False once another build of the package was installed on the same target. */
    current: z.boolean(),
  }),
);
export type BuildInstall = z.infer<typeof BuildInstall>;

export const Build = named(
  'Build',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    package: BuildPackage,
    /** Counts up per package. */
    number: z.int().min(1),
    /** The package's own version (`1.4.2`), given or read from the file; null when neither says it. */
    build_version: z.string().nullable(),
    repo: z.string().nullable(),
    commit: z.string().nullable(),
    run_id: Ulid.nullable(),
    /** The pipeline run that recorded it (VM-3142). */
    pipeline_run_id: Ulid.nullable(),
    /** The file; null for an image and once the artifact was removed (`file` stays). */
    artifact_id: Ulid.nullable(),
    file: z.object({ name: z.string(), size: z.int().min(0), sha256: z.string() }).nullable(),
    image: z.object({ ref: z.string(), digest: z.string().nullable() }).nullable(),
    /** Read from the file; null for an image and a file of another or unreadable format. */
    facts: BuildFacts.nullable(),
    /** Tasks that came in since the package's previous build. */
    tasks: z.array(z.object({ id: Ulid, key: z.string(), title: z.string() })),
    tests: BuildTestState,
    channel: z.string(),
    /** At most one per package and channel. */
    recommended: z.boolean(),
    /** The recommended build of its channel that is newer than this one. */
    superseded_by: z.object({ id: Ulid, number: z.int(), build_version: z.string().nullable() }).nullable(),
    notes: z.string(),
    installs: z.array(BuildInstall),
    created_at: Timestamp,
    created_by: z.string(),
  }),
  'A build of a package (SPEC §17.47)',
);
export type Build = z.infer<typeof Build>;

export const BuildCreate = named(
  'BuildCreate',
  z
    .strictObject({
      /** Project id or slug; a run's own project without it. */
      project: z.string().min(1).optional(),
      package: BuildPackage,
      artifact_id: Ulid.optional(),
      image: z.strictObject({ ref: ImageRef, digest: Digest.optional() }).optional(),
      build_version: Label.optional(),
      repo: Label.optional(),
      commit: Commit.optional(),
      /** Task keys or ids; without them the tasks merged since the package's previous build. */
      tasks: z.array(z.string().min(1).max(64)).max(500).optional(),
      tests: BuildTestState.optional(),
      channel: BuildChannel.default(BUILD_DEFAULT_CHANNEL),
      recommended: z.boolean().optional(),
      notes: Text.optional(),
    })
    .refine((b) => (b.artifact_id === undefined) !== (b.image === undefined), {
      message: 'a build is either a file (artifact_id) or an image',
    }),
);
export type BuildCreate = z.input<typeof BuildCreate>;

export const BuildPatch = named(
  'BuildPatch',
  z.strictObject({
    tests: BuildTestState.optional(),
    channel: BuildChannel.optional(),
    recommended: z.boolean().optional(),
    notes: Text.optional(),
  }),
);
export type BuildPatch = z.input<typeof BuildPatch>;

export const BuildInstallCreate = named(
  'BuildInstallCreate',
  z.strictObject({ kind: BuildTargetKind, target: Label, note: z.string().max(1000).optional() }),
);
export type BuildInstallCreate = z.input<typeof BuildInstallCreate>;

export const BuildListQuery = listQuery(
  {
    package: 'string',
    number: 'number',
    channel: 'string',
    tests: 'enum',
    recommended: 'boolean',
    commit: 'string',
    created_at: 'time',
  },
  {
    project: z.string().optional(),
    package: z.string().optional(),
    channel: z.string().optional(),
    /** Builds of these artifacts' files (comma-separated ids). */
    artifact: z.string().max(4000).optional(),
  },
);
export type BuildListQuery = z.input<typeof BuildListQuery>;
