/**
 * Artifacts (SPEC §17.5, task 155): upload of run outputs (streamed, capped per object and per run), metadata,
 * content and retention. An artifact belongs to its run's project and is linked to the run's tasks plus the tasks
 * named on upload; after its kind's retention (`ARTIFACT_RETENTION_DAYS`) the `gc` job removes it unless a linked task
 * is still open (not done/cancelled) or a build in use holds it (recommended or installed somewhere, VM-3139).
 */
import {
  ARTIFACT_RETENTION_DAYS,
  ARTIFACT_RUN_MAX_BYTES,
  type Artifact,
  type ArtifactKind,
  type ArtifactStore,
  type ByteRange,
} from '@vibem/shared';
import type { Grant } from '../auth/tokens.js';
import type { Repositories } from '../db/index.js';
import type { ArtifactRecord } from '../db/repositories/artifacts.js';
import { checkVersion, HttpError } from '../errors.js';
import type { EventBus } from '../events/index.js';
import { ArtifactTooLargeError } from './local-store.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Task statuses that no longer keep artifacts. */
const CLOSED = new Set(['done', 'cancelled']);
/** Mime types: `type/subtype` with optional parameters, no control characters. */
const MIME = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-z0-9-]+=[a-z0-9._"-]+)*$/i;

export interface ArtifactUpload {
  runId: string;
  name: string;
  kind: ArtifactKind;
  mime: string | undefined;
  tasks: string[];
  data: AsyncIterable<Uint8Array>;
  /** Content-Length when the client sent one (checked before reading). */
  length?: number;
  grant: Grant;
  actor: string;
}

export interface ArtifactServiceOptions {
  repos: Pick<Repositories, 'artifacts' | 'runs' | 'tasks'> & Partial<Pick<Repositories, 'projects' | 'builds'>>;
  store: ArtifactStore;
  events?: EventBus;
  now?: () => number;
  runMaxBytes?: number;
}

export class ArtifactService {
  private readonly now: () => number;
  /**
   * Bytes of uploads in flight per run (VM-1294): their declared length (the per-object limit without one). Each new
   * upload's room is the run's cap less what is stored and what is in flight, so parallel uploads cannot each see the
   * same remaining quota; a re-check after the store (synchronous with the record) keeps the stored total within it.
   */
  private readonly inflight = new Map<string, number>();

  constructor(private readonly opts: ArtifactServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  private get repos() {
    return this.opts.repos;
  }

  async upload(input: ArtifactUpload): Promise<Artifact> {
    const run = this.repos.runs.get(input.runId);
    if (!run) throw HttpError.notFound('run not found');
    // Run tokens upload for their own run, nodes for runs placed on them (controllers are confined by the guard).
    if (input.grant.kind === 'run' && input.grant.run !== run.id) {
      throw new HttpError(403, 'forbidden', 'run tokens may only upload artifacts of their own run');
    }
    if (input.grant.kind === 'node' && run.node_id !== input.grant.node) throw HttpError.notFound('run not found');
    const mime = (input.mime ?? 'application/octet-stream').trim();
    if (!MIME.test(mime) || mime.length > 200) throw HttpError.badRequest('Content-Type must be a mime type');
    const taskIds = new Set(run.task_ids);
    for (const ref of input.tasks) {
      const task = this.repos.tasks.resolve(ref);
      if (!task) throw HttpError.badRequest(`task ${ref} not found in the run's project`);
      if (task.project_id !== run.project_id) {
        // An artifact belongs to its run's project (VM-866: the global controller's run lives in its internal project,
        // so its links to real projects' tasks end here): say where the task is and how its file gets there.
        const slug = (id: string) => this.repos.projects?.get(id)?.slug ?? id;
        throw HttpError.badRequest(
          `task ${task.key} is not in the run's project (${slug(run.project_id)}) but in ${slug(task.project_id)}: ` +
            `artifacts belong to their run's project; attach the file to the task instead ` +
            `(POST /tasks/${task.key}/attachments, vibem task attach ${task.key} <file> -p ${slug(task.project_id)})`,
        );
      }
      taskIds.add(task.id);
    }
    const max = this.opts.store.capabilities.maxBytes;
    const cap = this.opts.runMaxBytes ?? ARTIFACT_RUN_MAX_BYTES;
    const pending = this.inflight.get(run.id) ?? 0;
    const remaining = cap - this.repos.artifacts.runBytes(run.id) - pending;
    const limit = Math.min(max, remaining);
    if (limit <= 0) {
      throw tooLarge(
        pending > 0
          ? `the run's artifacts and its uploads in progress reached ${cap} bytes`
          : `the run's artifacts reached ${cap} bytes`,
      );
    }
    if (input.length !== undefined && input.length > limit) throw tooLarge(`artifact larger than ${limit} bytes`);
    // An upload without a length holds nothing in reserve: the re-check below still keeps the total within the cap.
    const reserved = input.length ?? 0;
    this.inflight.set(run.id, pending + reserved);
    let stored;
    try {
      stored = await this.opts.store.put({
        key: `${run.id}/${input.name}`,
        mime,
        data: input.data,
        maxBytes: limit,
      });
    } catch (err) {
      if (err instanceof ArtifactTooLargeError) throw tooLarge(`artifact larger than ${limit} bytes`);
      throw err;
    } finally {
      const left = (this.inflight.get(run.id) ?? 0) - reserved;
      if (left > 0) this.inflight.set(run.id, left);
      else this.inflight.delete(run.id);
    }
    // Parallel uploads without a length (or a store slower than its reservation) may have filled the run meanwhile:
    // the stored total is re-read here, synchronously with the record below, and the object dropped when it no longer fits.
    if (this.repos.artifacts.runBytes(run.id) + stored.size > cap) {
      await this.opts.store.delete(stored.storeRef).catch(() => false);
      throw tooLarge(`the run's artifacts reached ${cap} bytes`);
    }
    const createdAt = this.now();
    const record = this.repos.artifacts.create({
      project_id: run.project_id,
      run_id: run.id,
      task_ids: [...taskIds],
      kind: input.kind,
      name: input.name,
      mime,
      size: stored.size,
      sha256: stored.sha256,
      store_ref: stored.storeRef,
      created_by: input.actor,
      expires_at: new Date(createdAt + ARTIFACT_RETENTION_DAYS[input.kind] * DAY_MS).toISOString(),
    });
    this.opts.events?.publish({
      type: 'artifact.created',
      actor: input.actor,
      project_id: run.project_id,
      run_id: run.id,
      summary: `artifact ${record.name} (${record.kind}, ${record.size} bytes)`,
      data: { artifact_id: record.id, kind: record.kind, name: record.name, size: record.size },
    });
    return this.repos.artifacts.publicFields(record);
  }

  /**
   * The file a pipeline step built (VM-3148): a `build` artifact of the project without a run, with the limits of a run's
   * uploads; the files of the builds a pipeline run recorded count towards its total.
   */
  async storeStepFile(input: {
    projectId: string;
    pipelineRunId: string;
    name: string;
    mime: string | undefined;
    data: AsyncIterable<Uint8Array>;
    length?: number;
    actor: string;
  }): Promise<Artifact> {
    const mime = (input.mime ?? 'application/octet-stream').trim();
    if (!MIME.test(mime) || mime.length > 200) throw HttpError.badRequest('Content-Type must be a mime type');
    const cap = this.opts.runMaxBytes ?? ARTIFACT_RUN_MAX_BYTES;
    const used = (this.repos.builds?.list({ project_id: input.projectId }) ?? [])
      .filter((b) => b.pipeline_run_id === input.pipelineRunId)
      .reduce((n, b) => n + (b.file?.size ?? 0), 0);
    if (used >= cap) throw tooLarge(`the files of the pipeline run's builds reached ${cap} bytes`);
    const limit = Math.min(this.opts.store.capabilities.maxBytes, cap - used);
    if (input.length !== undefined && input.length > limit) throw tooLarge(`artifact larger than ${limit} bytes`);
    let stored;
    try {
      stored = await this.opts.store.put({
        key: `pipeline-runs/${input.pipelineRunId}/${input.name}`,
        mime,
        data: input.data,
        maxBytes: limit,
      });
    } catch (err) {
      if (err instanceof ArtifactTooLargeError) throw tooLarge(`artifact larger than ${limit} bytes`);
      throw err;
    }
    const record = this.repos.artifacts.create({
      project_id: input.projectId,
      run_id: null,
      task_ids: [],
      kind: 'build',
      name: input.name,
      mime,
      size: stored.size,
      sha256: stored.sha256,
      store_ref: stored.storeRef,
      created_by: input.actor,
      expires_at: new Date(this.now() + ARTIFACT_RETENTION_DAYS.build * DAY_MS).toISOString(),
    });
    this.opts.events?.publish({
      type: 'artifact.created',
      actor: input.actor,
      project_id: input.projectId,
      summary: `artifact ${record.name} (${record.kind}, ${record.size} bytes)`,
      data: { artifact_id: record.id, kind: record.kind, name: record.name, size: record.size },
    });
    return this.repos.artifacts.publicFields(record);
  }

  /**
   * Files attached to a task without a run (task VM-147): stored like run artifacts under `tasks/<task id>/`, linked to
   * the task, images as `screenshot` and other files as `attachment`; retention keeps them while the task is open.
   * The caller has validated them (count, types, sizes, redaction) against the project's config `attachments`.
   */
  async attachToTask(input: {
    task: { id: string; key: string; project_id: string };
    files: readonly {
      name: string;
      mime: string;
      kind: 'image' | 'file';
      size: number;
      /** The content (task VM-2106: large files stay on disk and are streamed). */
      data: () => AsyncIterable<Uint8Array>;
    }[];
    actor: string;
  }): Promise<Artifact[]> {
    const out: Artifact[] = [];
    const max = this.opts.store.capabilities.maxBytes;
    for (const f of input.files) {
      if (f.size > max) throw tooLarge(`attachment ${f.name} is larger than ${max} bytes`);
      const kind: ArtifactKind = f.kind === 'image' ? 'screenshot' : 'attachment';
      let stored;
      try {
        stored = await this.opts.store.put({
          key: `tasks/${input.task.id}/${f.name}`,
          mime: f.mime,
          data: f.data(),
          maxBytes: max,
        });
      } catch (err) {
        if (err instanceof ArtifactTooLargeError) throw tooLarge(`attachment ${f.name} is larger than ${max} bytes`);
        throw err;
      }
      const record = this.repos.artifacts.create({
        project_id: input.task.project_id,
        run_id: null,
        task_ids: [input.task.id],
        kind,
        name: f.name,
        mime: f.mime,
        size: stored.size,
        sha256: stored.sha256,
        store_ref: stored.storeRef,
        created_by: input.actor,
        expires_at: new Date(this.now() + ARTIFACT_RETENTION_DAYS[kind] * DAY_MS).toISOString(),
      });
      this.opts.events?.publish({
        type: 'artifact.created',
        actor: input.actor,
        project_id: input.task.project_id,
        task_id: input.task.id,
        summary: `${input.task.key}: attached ${record.name} (${record.kind}, ${record.size} bytes)`,
        data: { artifact_id: record.id, kind: record.kind, name: record.name, size: record.size, task: input.task.key },
      });
      out.push(this.repos.artifacts.publicFields(record));
    }
    return out;
  }

  /** The record, or 404 (also for a confined caller of another project). */
  load(id: string, ownProject: string | null = null): ArtifactRecord {
    const a = this.repos.artifacts.get(id);
    if (!a || (ownProject !== null && a.project_id !== ownProject)) throw HttpError.notFound('artifact not found');
    return a;
  }

  async content(record: ArtifactRecord, range?: ByteRange): Promise<AsyncIterable<Uint8Array>> {
    const { store } = this.opts;
    const data = await (range && store.capabilities.ranges
      ? store.get(record.store_ref, range)
      : store.get(record.store_ref));
    if (!data) throw HttpError.notFound('artifact content is missing from the store');
    return range && !store.capabilities.ranges ? slice(data, range) : data;
  }

  async delete(id: string, actor: string, ownProject: string | null = null, ifMatch?: number[]): Promise<void> {
    const a = checkVersion(this.load(id, ownProject), ifMatch);
    await this.opts.store.delete(a.store_ref);
    this.repos.artifacts.delete(a.id);
    this.opts.events?.publish({
      type: 'artifact.deleted',
      actor,
      project_id: a.project_id,
      summary: `artifact ${a.name} removed`,
      data: { artifact_id: a.id },
    });
  }

  /**
   * Retention (`gc` job): removes artifacts past `expires_at` whose linked tasks are all closed (or gone). Returns
   * what it removed and how many were kept for open tasks and for builds in use.
   */
  async gc(): Promise<{ removed: number; bytes: number; kept_for_open_tasks: number; kept_for_builds: number }> {
    const at = new Date(this.now()).toISOString();
    let removed = 0;
    let bytes = 0;
    let kept = 0;
    let keptForBuilds = 0;
    const inUse = this.repos.builds?.artifactsInUse() ?? new Set<string>();
    for (const a of this.repos.artifacts.expired(at, 10_000)) {
      if (inUse.has(a.id)) {
        keptForBuilds++;
        continue;
      }
      const open = a.task_ids.some((id) => {
        const t = this.repos.tasks.resolve(id);
        return t !== undefined && !CLOSED.has(t.status);
      });
      if (open) {
        kept++;
        continue;
      }
      await this.opts.store.delete(a.store_ref);
      this.repos.artifacts.delete(a.id);
      removed++;
      bytes += a.size;
    }
    return { removed, bytes, kept_for_open_tasks: kept, kept_for_builds: keptForBuilds };
  }
}

/** The bytes of `range` out of a whole object (a store that cannot read a part of one). */
async function* slice(data: AsyncIterable<Uint8Array>, { start, end }: ByteRange): AsyncIterable<Uint8Array> {
  let at = 0;
  for await (const chunk of data) {
    const part = chunk.subarray(Math.max(0, start - at), Math.max(0, end + 1 - at));
    if (part.byteLength) yield part;
    at += chunk.byteLength;
    if (at > end) return;
  }
}

const tooLarge = (message: string) => new HttpError(413, 'bad_request', message, { reason: 'too_large' });
