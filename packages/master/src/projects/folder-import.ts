/**
 * `POST /projects/import-folder` (VM-2833, SPEC §17.34): an uploaded folder becomes a workshop. The archive is staged
 * and unpacked below `<data dir>/folder-imports` (never the OS temp dir, which may be memory), checked by the same code
 * as `vibem project import-folder` (`@vibem/shared/import-folder`) and committed on top of the seeded workspace while
 * the project is being created, so a failed push leaves no half-made project behind. A dry run stops after the checks.
 * Nothing staged survives the request; what a killed master left is removed before the first import of the next one.
 */
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  IMPORT_ARCHIVE_MAX_BYTES,
  IMPORT_LISTED_FILES,
  IMPORT_MAX_FILE_MB,
  type FolderImportQuery,
  type FolderImportResult,
  type GitIdentity,
  type Project,
} from '@vibem/shared';
import { commitAndPush, disposePlan, planImport, summaryOf, type ImportPlan } from '@vibem/shared/import-folder';
import { HttpError } from '../errors.js';
import type { MemoryService } from '../memory/service.js';
import type { TaskActor } from '../tasks/service.js';
import { unpackFolder, type UnpackLimits } from './folder-archive.js';
import type { ProjectService } from './service.js';

export interface FolderImporterOptions {
  projects: Pick<ProjectService, 'create' | 'fillProvider'>;
  memory: Pick<MemoryService, 'create'>;
  /** The project's commit identity (config `git.identity`). */
  identity: (projectId: string) => GitIdentity;
  /** Staging directory; the importer owns it. */
  dir: string;
  log?: (msg: string) => void;
  limits?: UnpackLimits & { archiveBytes?: number };
}

export interface FolderUpload {
  data: AsyncIterable<Uint8Array>;
  /** Content-Length, checked before reading. */
  length?: number;
}

const GIT_TIMEOUT_MS = 10 * 60_000;

export class FolderImporter {
  private ready: Promise<void> | null = null;

  constructor(private readonly opts: FolderImporterOptions) {}

  private init(): Promise<void> {
    this.ready ??= (async () => {
      await rm(this.opts.dir, { recursive: true, force: true });
      await mkdir(this.opts.dir, { recursive: true, mode: 0o700 });
    })().catch((err: unknown) => {
      this.ready = null;
      throw err;
    });
    return this.ready;
  }

  async import(upload: FolderUpload, query: FolderImportQuery, who: TaskActor): Promise<FolderImportResult> {
    // Before the upload is read, for a dry run too: its answer must not promise what the import refuses (VM-3100).
    this.opts.projects.fillProvider(query.git_provider);
    await this.init();
    const work = await mkdtemp(join(this.opts.dir, 'import-'));
    let plan: ImportPlan | undefined;
    try {
      const archive = join(work, 'archive');
      await this.stage(upload, archive);
      const files = join(work, 'files');
      await mkdir(files, { mode: 0o700 });
      const folder = await unpackFolder(archive, files, this.opts.limits);
      await rm(archive, { force: true });

      const maxFileMb = query.max_file_mb ?? IMPORT_MAX_FILE_MB;
      plan = await planImport(folder.dir, {
        maxFileMb,
        listIgnored: true,
        tmpDir: work,
        // The archive's files meet no configuration of the host: no filters, hooks or global ignore file.
        git: {
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            HOME: work,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
          },
          timeoutMs: GIT_TIMEOUT_MS,
        },
      });
      plan.skipped.push(...folder.skipped);

      const name = query.name ?? folder.name;
      const dryRun = query.dry_run === 'true';
      const report = {
        name,
        files: plan.included.length,
        bytes: plan.bytes,
        included: plan.included.slice(0, IMPORT_LISTED_FILES),
        skipped_count: plan.skipped.length,
        skipped: plan.skipped.slice(0, IMPORT_LISTED_FILES),
      };
      if (dryRun) return { dry_run: true, project: null, ...report };
      if (!name) {
        throw new HttpError(400, 'validation_failed', 'the archive holds files, not one folder: give a name', {
          field: 'name',
        });
      }
      if (plan.included.length === 0) {
        throw new HttpError(400, 'validation_failed', 'nothing to import: every file was left out', {
          reason: 'nothing_to_import',
          skipped: report.skipped,
        });
      }
      const project = await this.create(plan, name, folder.name ?? name, query, who);
      return { dry_run: false, project, ...report };
    } finally {
      if (plan) await disposePlan(plan);
      await rm(work, { recursive: true, force: true });
    }
  }

  private async create(
    plan: ImportPlan,
    name: string,
    folder: string,
    query: FolderImportQuery,
    who: TaskActor,
  ): Promise<Project> {
    const project = await this.opts.projects.create(
      {
        name,
        kind: 'workshop',
        description: query.description ?? `Imported from the folder ${folder}.`,
        ...(query.git_provider ? { git_provider: query.git_provider } : {}),
      },
      who.actor,
      {
        fill: async ({ project: p, remote, branch }, git) => {
          const credential = await git.gitCredential?.();
          if (!credential) throw HttpError.conflict(`the git provider ${git.name} gives the master no way to push`);
          try {
            await commitAndPush(
              plan,
              {
                remote,
                username: credential.username,
                token: credential.password,
                base: branch,
                branch,
                identity: this.opts.identity(p.id),
              },
              `Import ${folder} (${plan.included.length} files)`,
            );
          } catch (err) {
            throw new HttpError(503, 'unavailable', `committing the folder failed: ${(err as Error).message}`);
          }
        },
      },
    );
    try {
      this.opts.memory.create(
        project,
        { kind: 'state', title: `Imported folder ${folder}`, body: await summaryOf(plan, folder), tags: ['import'] },
        who,
      );
    } catch (err) {
      // The workshop has its files; only the note about them is missing.
      this.opts.log?.(`import of ${project.slug}: the memory entry was not written: ${(err as Error).message}`);
    }
    return project;
  }

  private async stage(upload: FolderUpload, file: string): Promise<void> {
    const max = this.opts.limits?.archiveBytes ?? IMPORT_ARCHIVE_MAX_BYTES;
    const tooLarge = () =>
      new HttpError(413, 'bad_request', `the archive is larger than ${Math.floor(max / 1048576)} MB`, {
        reason: 'too_large',
      });
    if (upload.length !== undefined && upload.length > max) throw tooLarge();
    let size = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, done) {
        size += chunk.length;
        if (size > max) done(tooLarge());
        else done(null, chunk);
      },
    });
    await pipeline(upload.data, counter, createWriteStream(file, { flags: 'wx', mode: 0o600 })).catch(
      (err: unknown) => {
        // The browser cancelled the upload or lost its connection: no fault of the master, nobody reads the answer.
        if ((err as { code?: unknown }).code === 'ECONNRESET') throw HttpError.badRequest('the upload was cut off');
        throw err;
      },
    );
    if (size === 0) throw HttpError.badRequest('the request has no archive: send the .zip or .tar.gz as the body');
  }
}
