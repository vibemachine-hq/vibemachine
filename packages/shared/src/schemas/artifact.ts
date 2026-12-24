/**
 * Artifacts (SPEC §17.5, task 155): outputs of runs — screenshots, test reports, coverage, logs, build outputs, diffs —
 * uploaded by the run (or its node) as a raw body, stored through the `ArtifactStore` extension, linked to the run's
 * project and tasks, removed by the `gc` job after their kind's retention unless a linked task is still open.
 */
import { z } from 'zod';
import { listQuery } from '../api/list.js';
import { Timestamp, Ulid, Version } from './common.js';
import { named } from './registry.js';

export const ARTIFACT_KINDS = [
  'screenshot',
  'test_report',
  'coverage',
  'log',
  'build',
  'diff',
  'other',
  'attachment',
] as const;
export const ArtifactKind = named('ArtifactKind', z.enum(ARTIFACT_KINDS));
export type ArtifactKind = z.infer<typeof ArtifactKind>;

/** Days an artifact is kept after its creation (then removed by `gc`, unless a linked task is open). */
export const ARTIFACT_RETENTION_DAYS: Readonly<Record<ArtifactKind, number>> = {
  screenshot: 30,
  test_report: 90,
  coverage: 30,
  log: 14,
  build: 14,
  diff: 90,
  other: 30,
  /** Images and files the owner attached to a chat message (task 537). */
  attachment: 30,
};
/** Largest single artifact (bytes). */
export const ARTIFACT_MAX_BYTES = 100 * 1024 * 1024;
/** Total artifact bytes one run may upload. */
export const ARTIFACT_RUN_MAX_BYTES = 1024 * 1024 * 1024;

/** File-name-like artifact names, in any script (VM-2648): no paths, no control or invisible characters. */
export const ArtifactName = z
  .string()
  .min(1)
  .max(200)
  .regex(
    /^(?:[A-Za-z0-9._]|(?![\x20-\x7e])[\p{L}\p{M}\p{N}\p{P}\p{S}])(?:[A-Za-z0-9 ._()+,=@-]|(?![\x20-\x7e])[\p{L}\p{M}\p{N}\p{P}\p{S}])*$/u,
    'letters, digits, space and ._()+,=@- (no path separators)',
  );

export const Artifact = named(
  'Artifact',
  z.object({
    id: Ulid,
    version: Version,
    project_id: Ulid,
    run_id: Ulid.nullable(),
    /** Linked tasks (the run's tasks plus `?task=`); an open linked task keeps the artifact past its retention. */
    task_ids: z.array(Ulid),
    kind: ArtifactKind,
    name: ArtifactName,
    mime: z.string(),
    size: z.int().min(0),
    /** Hex sha256 of the content. */
    sha256: z.string(),
    created_at: Timestamp,
    /** `owner`, `run:<id>`, `node:<id>`, … */
    created_by: z.string(),
    /** When `gc` may remove it (created_at + retention of its kind). */
    expires_at: Timestamp,
  }),
  'A stored run output (SPEC §17.5)',
);
export type Artifact = z.infer<typeof Artifact>;

/** `POST /runs/:id/artifacts?name=&kind=&task=` — the body is the raw content (`Content-Type` = its mime type). */
export const ArtifactUploadQuery = named(
  'ArtifactUploadQuery',
  z.object({
    name: ArtifactName,
    kind: ArtifactKind.default('other'),
    /** Extra task keys/ids of the run's project to link (repeatable). */
    task: z.union([z.string(), z.array(z.string())]).optional(),
  }),
);
export type ArtifactUploadQuery = z.input<typeof ArtifactUploadQuery>;

/** `GET /artifacts` */
export const ArtifactListQuery = listQuery(
  {
    project_id: 'string',
    run_id: 'string',
    kind: 'enum',
    name: 'string',
    task_ids: 'array',
    created_at: 'time',
    size: 'number',
  },
  {
    /** Shorthands: project slug/id, run id, task key/id. */
    project: z.string().optional(),
    run: z.string().optional(),
    task: z.string().optional(),
  },
);
export type ArtifactListQuery = z.input<typeof ArtifactListQuery>;

/** `GET /tasks/:id/attachments` (task VM-147). */
export const TaskAttachmentListQuery = listQuery({
  run_id: 'string',
  kind: 'enum',
  name: 'string',
  created_at: 'time',
  size: 'number',
});
export type TaskAttachmentListQuery = z.input<typeof TaskAttachmentListQuery>;
