/**
 * Files for the owner in a chat (task VM-1414, `POST /runs/:id/chat-files`): a controller or chat session hands over
 * files — a ruleset JSON to import, a script, an exported report — instead of pasting them. They are validated like a
 * message's attachments (config `attachments`: count, sizes, types), checked for secrets (the redactor's patterns and
 * the vault's values: a text file it would change is refused, nothing is stored), stored as artifacts of the session
 * and shown as one `files` card (a chat request answered at once).
 */
import {
  attachmentFileName,
  type ChatFilesRequest,
  type ChatRequest,
  type ChatRequestFilesSpec,
  type Config,
} from '@vibem/shared';
import type { ArtifactService } from '../artifacts/service.js';
import type { Grant } from '../auth/tokens.js';
import { HttpError } from '../errors.js';
import { attachmentData, validateAttachments, type AttachmentSources } from './attachments.js';
import type { ChatRequests } from './chat-requests.js';

export interface ChatFilesDeps {
  requests: Pick<ChatRequests, 'session' | 'create'>;
  artifacts: Pick<ArtifactService, 'upload' | 'delete'>;
  /** The project's config `attachments`. */
  limits: (projectId: string) => Config['attachments'];
  redact: (text: string) => string;
  now: () => number;
  /** Staged uploads of the caller (task VM-2106). */
  sources?: (actor: string) => AttachmentSources;
}

export class ChatFiles {
  constructor(private readonly deps: ChatFilesDeps) {}

  async send(runId: string, body: ChatFilesRequest, grant: Grant, actor: string): Promise<ChatRequest> {
    const run = this.deps.requests.session(runId, grant);
    const files = await validateAttachments(
      body.attachments,
      this.deps.limits(run.project_id),
      this.deps.redact,
      new Date(this.deps.now()),
      this.deps.sources?.(actor) ?? {},
    );
    const secret = files.flatMap((f, i) => (f.redacted ? [body.attachments[i]!.name] : []));
    if (secret.length) {
      throw HttpError.badRequest(
        `${secret.join(', ')} ${secret.length === 1 ? 'contains' : 'contain'} a secret (a token, key or password the ` +
          'secret scan knows); nothing was posted. Remove it (refer to the vault secret by name instead) and send again',
        { reason: 'secret_found', files: secret },
      );
    }
    // Names as given (the workspace path prefix of message attachments is not needed for a download), unique per card.
    const used = new Set<string>();
    const names = body.attachments.map((a) => {
      const base = attachmentFileName(a.name);
      let name = base;
      for (let n = 2; used.has(name); n++) name = base.replace(/(\.[^.]*)?$/, (ext) => `-${n}${ext}`);
      used.add(name);
      return name;
    });
    const stored: string[] = [];
    try {
      for (const [i, f] of files.entries()) {
        const a = await this.deps.artifacts.upload({
          runId: run.id,
          name: names[i]!,
          kind: 'attachment',
          mime: f.mime,
          tasks: [],
          data: attachmentData(f),
          length: f.size,
          grant,
          actor,
        });
        stored.push(a.id);
      }
      const spec: ChatRequestFilesSpec = {
        ...(body.title ? { title: body.title } : {}),
        ...(body.note ? { text: body.note } : {}),
        files: stored.map((artifact_id) => ({ artifact_id })),
      };
      return this.deps.requests.create(run.id, { kind: 'files', spec }, grant, actor);
    } catch (err) {
      // A card that could not be shown leaves no orphaned files behind.
      for (const id of stored) await this.deps.artifacts.delete(id, actor).catch(() => undefined);
      throw err;
    }
  }
}
