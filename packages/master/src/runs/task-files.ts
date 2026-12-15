/**
 * A task's files for a run on it (task VM-150): the artifacts attached to the task itself (no run; VM-147), oldest
 * first, read from the artifact store within the config `attachments` limits — at most `max_files`, together at most
 * `total_max_mb`; images (by type, of `image_types`) become image input, everything else a workspace file. What does
 * not fit is counted, so the prompt can say so.
 */
import {
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_NODE_INLINE_BYTES,
  type Artifact,
  type Config,
  type Task,
} from '@vibem/shared';
import type { TaskFiles } from './dispatch.js';

const MB = 1024 * 1024;

export interface TaskFileSource {
  /** The task's run-less artifacts (any order). */
  list(task: Task): readonly Artifact[];
  /** The bytes of one. */
  read(artifact: Artifact): Promise<Buffer>;
}

export function taskFilesLoader(
  source: TaskFileSource,
  limits: (projectId: string) => Config['attachments'],
): (task: Task) => Promise<TaskFiles> {
  return async (task) => {
    const l = limits(task.project_id);
    const images = new Set<string>(
      l.image_types.filter((t) => (ATTACHMENT_IMAGE_TYPES as readonly string[]).includes(t)),
    );
    const all = [...source.list(task)]
      .filter((a) => a.run_id === null && a.task_ids.includes(task.id))
      .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const out: TaskFiles = { files: [], skipped: 0 };
    let total = 0;
    const seen = new Set<string>();
    for (const a of all) {
      const name = a.name.toLowerCase();
      if (out.files.length >= l.max_files || total + a.size > l.total_max_mb * MB || seen.has(name)) {
        out.skipped++;
        continue;
      }
      const mime = a.mime.split(';')[0]!.trim().toLowerCase();
      const kind = images.has(mime) ? 'image' : 'file';
      seen.add(name);
      // Large files are not read here: the node streams them from the store (task VM-2106).
      if (kind === 'file' && a.size > ATTACHMENT_NODE_INLINE_BYTES) {
        total += a.size;
        out.files.push({ name: a.name, mime: a.mime, kind, size: a.size, artifact_id: a.id });
        continue;
      }
      const bytes = await source.read(a);
      total += bytes.length;
      out.files.push({
        name: a.name,
        mime: a.mime,
        kind,
        size: bytes.length,
        data: bytes.toString('base64'),
        artifact_id: a.id,
      });
    }
    return out;
  };
}

/** Reads an artifact's content into memory (task files are capped by the attachment limits). */
export async function readArtifact(content: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of content) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}
