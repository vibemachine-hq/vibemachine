/**
 * Weekly fact review (VM-1764, SPEC §4.10): facts nobody confirms go stale `memory.fact_review_days` after they were
 * written or last confirmed. Once a week each project with facts due within {@link REVIEW_WINDOW_DAYS} days gets one
 * notice listing them, the soonest first, with the one-line ways to keep or retire each (the Memory page's review
 * filter has the buttons). The project controller reads it in its inbox and with `vibem memory review`.
 *
 * Checked by a timer (hourly); the previous notice of the project (`dedup_key` `memory-review:<project id>`) tells
 * whether a week has passed, so master restarts neither skip nor repeat one. Nothing due = no notice.
 */
import { NOTICE_TTL_DAYS, type InboxItem, type Memory } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { NOTICE_OK } from '../inbox/notice.js';
import type { MemoryService } from './service.js';
import { REVIEW_WINDOW_DAYS } from './stale.js';

export const memoryReviewKey = (projectId: string) => `memory-review:${projectId}`;
/** One review notice per project per this long. */
export const MEMORY_REVIEW_EVERY_MS = 7 * 86_400_000;
/** How often the timer looks. */
export const MEMORY_REVIEW_CHECK_MS = 60 * 60_000;
/** Facts listed in one notice before "… and N more". */
const LIST_MAX = 30;
const ACTOR = 'system';

export interface MemoryReviewDeps {
  repos: Pick<Repositories, 'projects' | 'inbox'>;
  memory: Pick<MemoryService, 'reviewQueue' | 'sweep'>;
  events?: EventBus;
  now?: () => number;
  /** The web UI's base URL for links (`ui_url`); relative links without it. */
  uiUrl?: () => string | null;
}

export class MemoryReviewNotices {
  constructor(private readonly deps: MemoryReviewDeps) {}

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Posts the notices that are due; returns them. */
  tick(): InboxItem[] {
    const created: InboxItem[] = [];
    for (const project of this.deps.repos.projects.list()) {
      const item = this.project(project.id, project.slug);
      if (item) created.push(item);
    }
    return created;
  }

  /** The project's review notice when a week has passed since the last one and facts are due; null otherwise. */
  project(projectId: string, slug: string): InboxItem | null {
    const key = memoryReviewKey(projectId);
    const last = this.deps.repos.inbox.byDedupKey(key);
    const now = this.now();
    if (last && now - Date.parse(last.created_at) < MEMORY_REVIEW_EVERY_MS) return null;
    // Facts already past their review date go stale first; the notice lists the ones still current.
    this.deps.memory.sweep(projectId);
    const due = this.deps.memory.reviewQueue(projectId);
    if (due.length === 0) return null;
    const text = reviewText(slug, due, now, this.deps.uiUrl?.() ?? null);
    const publish = () => {
      const item = this.deps.repos.inbox.create({
        project_id: projectId,
        type: 'notice',
        title: `Memory review: ${due.length} ${due.length === 1 ? 'fact goes' : 'facts go'} stale within ${REVIEW_WINDOW_DAYS} days unless confirmed`,
        context: text,
        options: [{ key: NOTICE_OK, label: 'OK' }],
        default_option: NOTICE_OK,
        urgency: 'low',
        blocking: false,
        dedup_key: key,
        auto_resolve_at: new Date(now + NOTICE_TTL_DAYS * 86_400_000).toISOString(),
        created_by: ACTOR,
      });
      for (const type of ['notice.created', 'inbox.created']) {
        this.deps.events?.publish({
          type,
          project_id: projectId,
          actor: ACTOR,
          summary: type === 'notice.created' ? `notice: ${item.title}` : item.title,
          data: item as never,
        });
      }
      return item;
    };
    return this.deps.events ? this.deps.events.atomic(publish) : publish();
  }
}

/** The notice body: one line per fact with when it goes stale, then how to keep or retire it. */
export function reviewText(
  slug: string,
  due: readonly { memory: Memory; due_at: string }[],
  now: number,
  uiUrl: string | null,
): string {
  const lines = due.slice(0, LIST_MAX).map(({ memory: m, due_at }) => {
    const left = Math.max(0, Math.round((Date.parse(due_at) - now) / 86_400_000));
    return `- ${m.title} (${m.id}, ${left === 0 ? 'today' : `in ${left} d`})`;
  });
  if (due.length > LIST_MAX) lines.push(`- … and ${due.length - LIST_MAX} more (vibem memory review)`);
  const link = `${uiUrl ? uiUrl.replace(/\/+$/, '') : ''}/projects/${slug}/memory?review=1`;
  return [
    `These facts were not confirmed for a while and go stale (out of run prompts, still searchable) within ` +
      `${REVIEW_WINDOW_DAYS} days:`,
    '',
    ...lines,
    '',
    `Still true: \`vibem memory confirm <id>\` (restarts its clock) or \`vibem memory set <id> --keep\` (never ages). ` +
      `No longer true: \`vibem memory set <id> --stale\`. Or on the Memory page: ${link}`,
  ].join('\n');
}
