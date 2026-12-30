/**
 * Project files API and node messages (SPEC §17.46, task VM-3075). Content travels as raw request/response bodies:
 * uploads in resumable pieces (`PUT …/uploads/:upload?offset=`), downloads with `Range`.
 */
import { z } from 'zod';
import { Timestamp, Ulid } from './common.js';
import {
  PROJECT_FILES_BATCH,
  PROJECT_FILES_MAX_ENTRIES,
  projectFilePathProblem,
  projectLinkProblem,
} from './project-files-rules.js';
import { named } from './registry.js';

const Sha256 = z.string().regex(/^[0-9a-f]{64}$/, 'a hex sha256');

export const ProjectFilePath = z.string().superRefine((p, ctx) => {
  const problem = projectFilePathProblem(p);
  if (problem) ctx.addIssue({ code: 'custom', message: problem });
});

export const ProjectFileEntry = named(
  'ProjectFileEntry',
  z.object({
    path: z.string(),
    type: z.enum(['file', 'dir', 'symlink']),
    size: z.int().min(0),
    sha256: Sha256.nullable(),
    executable: z.boolean(),
    target: z.string().nullable(),
  }),
  'A file, folder or link of a project (SPEC §17.46)',
);
export type ProjectFileEntry = z.infer<typeof ProjectFileEntry>;

/** What a folder of the project's files shows: its direct children, folders with everything below them summed up. */
export const ProjectFileItem = named(
  'ProjectFileItem',
  z.object({
    name: z.string(),
    path: z.string(),
    type: z.enum(['file', 'dir', 'symlink']),
    /** Bytes; of a folder, all files below it. */
    size: z.int().min(0),
    /** Files below a folder (1 for a file, 0 for a link). */
    files: z.int().min(0),
    sha256: Sha256.nullable(),
    executable: z.boolean(),
    target: z.string().nullable(),
    /** Content that is not on the master any more (restored without this backup part): add the file again. */
    missing: z.boolean(),
    added_at: Timestamp.nullable(),
    added_by: z.string().nullable(),
  }),
);
export type ProjectFileItem = z.infer<typeof ProjectFileItem>;

export const PROJECT_FILE_COPY_STATES = ['fetching', 'ready', 'partial', 'failed'] as const;
/** One node's copy of the project's files. */
export const ProjectFileCopy = named(
  'ProjectFileCopy',
  z.object({
    node_id: Ulid,
    node_name: z.string(),
    /** `ready`: a whole version; `partial`: some files of it (the next run fetches the rest). */
    state: z.enum(PROJECT_FILE_COPY_STATES),
    /** It holds every file of the current version. */
    current: z.boolean(),
    /** Bytes on the node's disk. */
    bytes: z.int().min(0),
    /** The transfer: what is there of what the version needs. */
    bytes_done: z.int().min(0),
    bytes_total: z.int().min(0),
    error: z.string().nullable(),
    updated_at: Timestamp,
  }),
);
export type ProjectFileCopy = z.infer<typeof ProjectFileCopy>;

export const ProjectFileUpload = named(
  'ProjectFileUpload',
  z.object({
    id: Ulid,
    path: z.string(),
    size: z.int().min(0),
    /** Bytes the master has; the next piece starts here. */
    offset: z.int().min(0),
    created_by: z.string(),
    updated_at: Timestamp,
  }),
);
export type ProjectFileUpload = z.infer<typeof ProjectFileUpload>;

export const ProjectFiles = named(
  'ProjectFiles',
  z.object({
    /** Where runs see them. */
    mount: z.string(),
    /** Names the current version; null = no files. */
    rev: Sha256.nullable(),
    files: z.int().min(0),
    /** Size of the files as runs see them. */
    bytes: z.int().min(0),
    /** Files whose content is not on the master any more; runs go without them. */
    missing: z.int().min(0),
    /** What they take on the master (equal files once), with unfinished uploads. */
    stored_bytes: z.int().min(0),
    /** Config `project_files.max_gb`. */
    limit_bytes: z.int().min(0),
    /** Free on the master's disk above `project_files.min_free_gb`; null = unknown. */
    available_bytes: z.int().min(0).nullable(),
    /** Scheduled backups hold them (config `backups.project_files`, `backups.parts`). */
    in_backups: z.boolean(),
    /** The folder shown (`''` = the top) and its direct children. */
    dir: z.string(),
    items: z.array(ProjectFileItem),
    /** More children than shown. */
    truncated: z.boolean(),
    copies: z.array(ProjectFileCopy),
    uploads: z.array(ProjectFileUpload),
  }),
  "A project's files: totals, one folder, the nodes' copies and unfinished uploads",
);
export type ProjectFiles = z.infer<typeof ProjectFiles>;

export const ProjectFilesQuery = z.object({ dir: z.string().max(1000).optional() });

export const ProjectFilesManifest = named(
  'ProjectFilesManifest',
  z.object({
    rev: Sha256.nullable(),
    entries: z.array(ProjectFileEntry).max(PROJECT_FILES_MAX_ENTRIES),
  }),
);
export type ProjectFilesManifest = z.infer<typeof ProjectFilesManifest>;

export const ProjectFileAdd = named(
  'ProjectFileAdd',
  z
    .object({
      path: ProjectFilePath,
      type: z.enum(['file', 'dir', 'symlink']).default('file'),
      /** Files: the size in bytes. */
      size: z.int().min(0).optional(),
      /** Files: the content's sha256 when the caller knows it: checked, and nothing is sent when the project has it. */
      sha256: Sha256.optional(),
      /** Files: absent = told from the content (a script, an ELF or Mach-O program). */
      executable: z.boolean().optional(),
      /** Links: where it points, relative and inside the project's files. */
      target: z.string().optional(),
      /** Files without `sha256`: tells the same source file again (its time stamp), so an upload goes on. */
      source: z.string().max(200).optional(),
    })
    .superRefine((e, ctx) => {
      if (e.type === 'file' && e.size === undefined)
        ctx.addIssue({ code: 'custom', path: ['size'], message: 'a file needs its size' });
      if (e.type !== 'symlink') return;
      const problem = e.target === undefined ? 'a link needs its target' : projectLinkProblem(e.path, e.target);
      if (problem) ctx.addIssue({ code: 'custom', path: ['target'], message: problem });
    }),
);
export type ProjectFileAdd = z.input<typeof ProjectFileAdd>;

export const ProjectFilesAdd = named(
  'ProjectFilesAdd',
  z.object({ entries: z.array(ProjectFileAdd).min(1).max(PROJECT_FILES_BATCH) }),
);
export type ProjectFilesAdd = z.input<typeof ProjectFilesAdd>;

export const ProjectFilesAdded = named(
  'ProjectFilesAdded',
  z.object({
    /** In the order of the request: `done`, or `upload` = send the content from `offset` to `upload_id`. */
    results: z.array(
      z.object({
        path: z.string(),
        state: z.enum(['done', 'upload']),
        upload_id: Ulid.nullable(),
        offset: z.int().min(0),
      }),
    ),
  }),
);
export type ProjectFilesAdded = z.infer<typeof ProjectFilesAdded>;

export const ProjectFileUploadParams = z.object({ id: z.string(), upload: Ulid });
export const ProjectFileUploadQuery = z.object({ offset: z.coerce.number().int().min(0) });
export const ProjectFileUploadResult = named(
  'ProjectFileUploadResult',
  z.object({
    offset: z.int().min(0),
    /** The file is complete, checked and part of the project's files. */
    done: z.boolean(),
  }),
);
export type ProjectFileUploadResult = z.infer<typeof ProjectFileUploadResult>;

export const ProjectFileContentParams = z.object({ id: z.string(), sha256: Sha256 });
export const ProjectFileContentQuery = z.object({
  /** File name of the download. */
  name: z.string().max(255).optional(),
});

export const ProjectFilesRemoveQuery = z.object({
  /** The file, link or folder (with everything below it). */
  path: ProjectFilePath,
});
export const ProjectFilesRemoved = named(
  'ProjectFilesRemoved',
  z.object({
    removed: z.int().min(0),
    /** Freed on the master; the nodes follow (at once, or when they connect or their run ends). */
    freed_bytes: z.int().min(0),
  }),
);
export type ProjectFilesRemoved = z.infer<typeof ProjectFilesRemoved>;

// ── Node messages (protocol 51) ───────────────────────────────────────────────

/** `run.start.project_files`: the version the run was started with (the node reads the manifest itself). */
export const RunProjectFiles = z.object({
  rev: Sha256,
  files: z.int().min(0),
  bytes: z.int().min(0),
  /** Free space the transfer leaves on the node's disk (config `project_files.min_free_gb`). */
  min_free_bytes: z.int().min(0),
});
export type RunProjectFiles = z.infer<typeof RunProjectFiles>;

/**
 * Master → node: the project's files changed; drop what version `rev` does not need (null: everything). What a live
 * run still uses goes when that run ends. Answered by `command.result`.
 */
export const NodeProjectFilesPruneMessage = z.object({
  type: z.literal('project_files.prune'),
  request_id: z.string().min(1).max(64),
  project_id: Ulid,
  rev: Sha256.nullable(),
});
export type NodeProjectFilesPruneMessage = z.infer<typeof NodeProjectFilesPruneMessage>;

/** Node → master: the copies it holds. `full` = all of them (after `welcome` and a disk GC), else only changed ones. */
export const NodeProjectFilesCopiesMessage = z.object({
  type: z.literal('project_files.copies'),
  full: z.boolean(),
  copies: z
    .array(
      z.object({
        project_id: Ulid,
        /** `gone`: nothing is left. */
        state: z.enum([...PROJECT_FILE_COPY_STATES, 'gone']),
        rev: Sha256.nullable(),
        bytes: z.int().min(0),
        bytes_done: z.int().min(0),
        bytes_total: z.int().min(0),
        error: z.string().max(500).nullable(),
      }),
    )
    .max(1000),
});
export type NodeProjectFilesCopiesMessage = z.infer<typeof NodeProjectFilesCopiesMessage>;
export type NodeProjectFilesCopy = NodeProjectFilesCopiesMessage['copies'][number];
