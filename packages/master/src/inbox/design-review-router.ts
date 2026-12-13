/**
 * Controller design review (VM-218, `task_types.design.approval: controller`): a new design review item is sent to the
 * project controller's session, which reviews the design against DESIGN.md and answers the item (Approve / Request
 * changes) — or leaves it open for the owner and says why in its thread. When no controller session can take it, the
 * item stays with the owner and its thread says so.
 */
import type { InboxItem, Project } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { projectConfigOf } from '../runs/side-modes.js';
import {
  DESIGN_APPROVE,
  DESIGN_CHANGES,
  isDesignReview,
  isVariantsReview,
  VARIANT_CHANGES,
  VARIANT_PICK,
} from '../tasks/design-review.js';

export interface DesignReviewRouterOptions {
  repos: Pick<Repositories, 'config' | 'projects' | 'tasks'>;
  /**
   * Sends a message about the item to the project controller (`RunService.controllerSend`); held for its usage limit,
   * the service notes the item itself (task VM-645).
   */
  send: (project: Project, text: string, actor: string, itemId: string) => Promise<unknown>;
  /** Adds a note to the item's thread (`InboxService.message`). */
  note: (item: InboxItem, text: string) => void;
}

export class DesignReviewRouter {
  constructor(private readonly opts: DesignReviewRouterOptions) {}

  /** The message for the controller, or null when the item is not a controller's design review. */
  message(item: InboxItem): string | null {
    if (!isDesignReview(item) || item.status !== 'open' || !item.project_id) return null;
    const config = projectConfigOf(this.opts.repos, item.project_id);
    if (config.task_types.design.approval !== 'controller') return null;
    const design = item.task_ids[0] ? this.opts.repos.tasks.get(item.task_ids[0]) : undefined;
    const name = design ? `${design.key} ${design.title}` : item.title;
    if (isVariantsReview(item)) {
      // Variants (VM-504): the controller picks one or sends variants back.
      const picks = item.options.filter((o) => o.key.startsWith(VARIANT_PICK)).map((o) => o.key);
      return (
        `Design variants review (inbox item ${item.id}): ${name} was drawn ${picks.length} times. This project's ` +
        'designs are approved by you (task_types.design.approval: controller).\n\n' +
        `Compare the variants against docs/DESIGN.md and the task's acceptance: \`vibem inbox show ${item.id}\` ` +
        "(each variant's folder, screenshots and summary). Then answer it:\n" +
        picks.map((k) => `- \`vibem inbox answer ${item.id} ${k}\` — that variant becomes the design.\n`).join('') +
        `- \`vibem inbox answer ${item.id} ${DESIGN_CHANGES} -m "<what to change>"\` — every variant goes back ` +
        `(\`${VARIANT_CHANGES}<name>\`: only that one).\n` +
        'A close call or a product decision you should not take alone: leave it open for the owner and say why ' +
        `(\`vibem inbox say ${item.id} "<why>"\`).`
      );
    }
    return (
      `Design review (inbox item ${item.id}): ${name}. This project's designs are approved by you ` +
      '(task_types.design.approval: controller).\n\n' +
      `Review it against docs/DESIGN.md and the task's acceptance: \`vibem inbox show ${item.id}\` (screenshots, the ` +
      "proposal folder on the merge branch, the run's summary). Then answer it:\n" +
      `- \`vibem inbox answer ${item.id} ${DESIGN_APPROVE}\` — the design is done; its implementation may start.\n` +
      `- \`vibem inbox answer ${item.id} ${DESIGN_CHANGES} -m "<what to change>"\` — it goes back to a design run ` +
      'with your text.\n' +
      'A product decision you should not take alone (new flows, removed features, a deviation from DESIGN.md): leave ' +
      `it open for the owner and say why (\`vibem inbox say ${item.id} "<why>"\`).`
    );
  }

  /** Called for every `inbox.created` event. */
  async onCreated(item: InboxItem): Promise<void> {
    const text = this.message(item);
    if (!text || !item.project_id) return;
    const project = this.opts.repos.projects.get(item.project_id);
    if (!project) return;
    try {
      await this.opts.send(project as Project, text, 'system', item.id);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      this.opts.note(item, `The project controller could not take this design review (${why}); it is yours.`);
    }
  }
}
