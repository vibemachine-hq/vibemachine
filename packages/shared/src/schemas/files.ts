/**
 * File browser (SPEC §14.1, task 167): read-only views of a project repo at a ref (the node's browse copy) or of a live
 * run/chat worktree (uncommitted changes included). The master forwards each request to the node holding the data
 * (`files` node message, protocol 13) and returns the node's answer.
 */
import { z } from 'zod';
import { Ulid } from './common.js';
import { named } from './registry.js';

/** Inline file content limit: larger files answer `too_large` with a download hint. */
export const FILES_READ_MAX_BYTES = 2 * 1024 * 1024;
/**
 * Largest file `GET /files/raw` downloads (VM-692): the node sends it base64 in one `files` answer, so it stays well
 * under the node connection's message limit. Larger files are only shown as a hint (clone the repo for them).
 */
export const FILES_DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;
/** Most tree entries / search matches / diff files one answer carries. */
export const FILES_TREE_MAX = 5000;
export const FILES_SEARCH_MAX = 500;
export const FILES_DIFF_MAX_FILES = 1000;
/** Patch text in a diff answer is cut at this many bytes. */
export const FILES_PATCH_MAX_BYTES = 1024 * 1024;

/** A repo-relative path: no leading slash, no `..` segment, no NUL. Empty = the repo root. */
export const RepoPath = z
  .string()
  .max(4096)
  .refine((p) => !p.startsWith('/') && !p.includes('\0') && !p.split('/').includes('..'), {
    message: 'expected a path inside the repo (relative, without ..)',
  });

/** A git ref name or commit (branch, tag, sha, `HEAD~1`); options-looking values are refused. */
export const GitRefName = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9_./~^@{}+-]+$/, 'expected a git ref (branch, tag or commit)')
  .refine((r) => !r.startsWith('-') && !r.includes('..'), { message: 'expected a single git ref' });

export const FILES_OPS = ['tree', 'read', 'search', 'diff'] as const;
export type FilesOp = (typeof FILES_OPS)[number];

/** Where the files come from: a ref of the repo mirror, or a live session's worktree. */
export const FilesSource = z.union([
  z.object({ ref: GitRefName }),
  z.object({ session: Ulid, base: GitRefName.optional() }),
]);
export type FilesSource = z.infer<typeof FilesSource>;

/** Master → node request body (inside the `files` message). */
export const FilesRequest = z.object({
  op: z.enum(FILES_OPS),
  project_slug: z.string().min(1).max(64),
  /** Repo name (mirror `<name>.git`) and its path inside the session workspace (`.` for the workspace repo). */
  repo: z.object({ name: z.string().min(1).max(200), path: z.string().max(1024) }),
  source: FilesSource,
  /** tree: directory (recursive below it); read: the file. */
  path: RepoPath.optional(),
  /** search: text to find in names and contents (case-insensitive, literal). */
  query: z.string().min(1).max(200).optional(),
  /** diff: compare against this ref (default: the repo's `merge_to`). */
  base: GitRefName.optional(),
  /**
   * read: the file's bytes for a download (VM-692) — base64 whatever the kind, up to {@link FILES_DOWNLOAD_MAX_BYTES}
   * (larger: `too_large` without content). Nodes before VM-692 ignore it and answer a normal read.
   */
  download: z.boolean().optional(),
});
export type FilesRequest = z.infer<typeof FilesRequest>;

const FileStatus = z.enum(['A', 'M', 'D', 'R', '?']);

export const FilesTreeEntry = z.object({
  path: z.string(),
  type: z.enum(['file', 'dir', 'link', 'submodule']),
  size: z.int().min(0).nullable(),
  /** Live worktrees: uncommitted state (`?` = untracked). */
  status: FileStatus.optional(),
});

export const FilesTree = named(
  'FilesTree',
  z.object({
    /** The commit the tree is of (worktrees: HEAD, plus uncommitted changes marked by `status`). */
    commit: z.string(),
    entries: z.array(FilesTreeEntry),
    truncated: z.boolean(),
    /**
     * Ref mode (task 325): the branch head on the remote as the master sees it (`git ls-remote`, cached ~60 s) — when
     * it differs from `commit`, the node's copy is behind (it updates on the node's next run there). Absent when not
     * checked (worktrees, shas, ssh remotes, unreachable remote).
     */
    remote_head: z.object({ branch: z.string(), sha: z.string(), checked_at: z.string() }).optional(),
    /**
     * No node has a copy of the repo yet (task 451): an empty tree instead of a 404 — a branch shows after the
     * project's first run on a node.
     */
    no_copy: z.boolean().optional(),
  }),
);
export type FilesTree = z.infer<typeof FilesTree>;

export const FilesRead = named(
  'FilesRead',
  z.object({
    path: z.string(),
    size: z.int().min(0),
    mime: z.string(),
    /** `utf8` text, `base64` for binary (images, PDF), null when not sent (`too_large`). */
    encoding: z.enum(['utf8', 'base64']).nullable(),
    content: z.string().nullable(),
    too_large: z.boolean(),
    /** Shown instead of the content when it is too large or binary without a viewer. */
    hint: z.string().nullable(),
  }),
);
export type FilesRead = z.infer<typeof FilesRead>;

export const FilesSearch = named(
  'FilesSearch',
  z.object({
    /** Paths whose name contains the query. */
    names: z.array(z.string()),
    matches: z.array(z.object({ path: z.string(), line: z.int().min(1), text: z.string() })),
    truncated: z.boolean(),
  }),
);
export type FilesSearch = z.infer<typeof FilesSearch>;

export const FilesDiff = named(
  'FilesDiff',
  z.object({
    base: z.string(),
    /** Head commit, or `worktree` for a live session (uncommitted changes included). */
    head: z.string(),
    files: z.array(
      z.object({
        path: z.string(),
        status: FileStatus,
        additions: z.int().min(0).nullable(),
        deletions: z.int().min(0).nullable(),
      }),
    ),
    patch: z.string(),
    truncated: z.boolean(),
  }),
);
export type FilesDiff = z.infer<typeof FilesDiff>;

/** `GET /projects/:id/files/:op` query. Exactly one of `ref` / `run` (default: the repo's default branch). */
export const FilesQuery = z.object({
  repo: z.string().min(1).max(200).optional(),
  ref: GitRefName.optional(),
  run: Ulid.optional(),
  path: RepoPath.optional(),
  q: z.string().min(1).max(200).optional(),
  base: GitRefName.optional(),
});
export type FilesQuery = z.infer<typeof FilesQuery>;
