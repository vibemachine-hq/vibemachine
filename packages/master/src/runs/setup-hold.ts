/**
 * Setup failure hold (task VM-49). A setup failure is a work run that ended `failed` before its agent ever ran
 * (`started_at` null: dispatch, workspace checkout, image, account, tool install). The scheduler would start the next
 * run seconds later and fail the same way, so after the second consecutive setup failure with the same error the
 * master holds the project's loop: it publishes `project.setup_held {item_id, reason, runs}` and opens one `blocked`
 * inbox item with the error and a fix hint. The hold ends when the owner answers the item (any answer but `wait`) or
 * resolves it, resumes the project (pause → resume), or a run of the project gets past setup (a manual run after the
 * fix). Runs before the last hold do not count again.
 *
 * A work run whose post-run push the remote refused for auth/permission (task VM-2182, push-denied.ts) counts as a
 * setup failure too, though its agent ran: the repo's credential cannot write, so every run would end the same way.
 * Its item names the repo and the fix (a token or key with write access), and such a run does not end a hold.
 */
import type { InboxCreate, InboxItem, JsonObject, Project, Run } from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import { isPushDenied, pushDeniedRepos } from './push-denied.js';

const WORK_MODES = new Set(['dev', 'test', 'merge']);
export const SETUP_HOLD_EVENT = 'project.setup_held';
/** Identical setup failures in a row that hold the loop. */
export const SETUP_HOLD_AFTER = 2;

export interface SetupHoldOptions {
  repos: Pick<Repositories, 'runs' | 'projects' | 'events' | 'inbox'>;
  events?: EventBus;
  /** Creates the inbox item (InboxService.create as the system); set once the inbox exists. */
  createItem?: (input: InboxCreate) => InboxItem;
}

/** A run that failed before its agent started. */
export function isSetupFailure(
  run: Pick<Run, 'mode' | 'status' | 'started_at'> & Partial<Pick<Run, 'reason'>>,
): boolean {
  if (!WORK_MODES.has(run.mode) || run.status !== 'failed') return false;
  return !run.started_at || isPushDenied({ status: run.status, reason: run.reason ?? null });
}

/** The error without what differs between runs of the same failure (ids, numbers, temp paths). */
export function setupErrorKey(reason: string | null | undefined): string {
  return (reason ?? '')
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, '<id>')
    .replace(/\/tmp\/\S+/g, '<tmp>')
    .replace(/\d+/g, 'N')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** What the owner can do about a setup error (a hint, not a diagnosis); null when nothing specific matches. */
export function fixHint(reason: string): string | null {
  // A mount without its source on the node (VM-2220; the second form is Docker's own text, from older nodes).
  if (/session directory incomplete|bind source path does not exist/i.test(reason)) {
    return "A directory the session mounts is gone on the node: start a fresh session (a new message or run). If the path is one of the node's automatic mounts, fix it there (`vibem node mount ls <node>`).";
  }
  // A clone container stopped from outside (VM-1568): the remotes are fine; the activity log says who stopped it.
  if (/stopped from outside the clone step/i.test(reason)) {
    return "Not a repo problem: something stopped the clone container (see the node's activity: docker.orphan_stopped, docker stops). Retry the run; if it repeats, report it with the run id.";
  }
  if (/remote transport|has no remote|clone|fetch|repository not found|could not read from remote/i.test(reason)) {
    return 'Check the repo remotes and their credentials (Repos page, or `vibem repo ls` / `vibem repo set <repo> --remote <url>`).';
  }
  if (/image|dockerfile|pull|build/i.test(reason)) {
    return "Check the project's run image (.vibemachine/Dockerfile) and the node's Docker (Nodes page).";
  }
  if (/account|login|credential|token|auth/i.test(reason)) {
    return 'Check the accounts and their logins on the node (Accounts page).';
  }
  if (/install|tool/i.test(reason)) return 'Check the tool install on the node (Nodes page, tools).';
  if (/node|placement|dispatch/i.test(reason)) return 'Check that a suitable node is connected (Nodes page).';
  return null;
}

/** The fix for a credential the remote refuses a push (VM-2182). */
export function pushDeniedFix(repos: readonly string[]): string {
  return (
    `Give ${repos.join(', ')} a credential with write access: a token with push rights (GitHub fine-grained: ` +
    'Contents read and write; GitLab: write_repository; Gitea/Forgejo: write:repository) or a deploy key with write ' +
    'access, on the Repos page (or `vibem repo set <repo> --credential-value -`).'
  );
}

/** {@link fixHint} for the setup-hold inbox item, with a generic fallback. */
export function setupFixHint(reason: string): string {
  return fixHint(reason) ?? 'Fix the cause, then answer this item to resume the loop.';
}

export interface SetupHold {
  at: string;
  reason: string;
  itemId: string | null;
}

export class SetupHoldMonitor {
  constructor(private readonly opts: SetupHoldOptions) {}

  private lastHold(projectId: string): SetupHold | null {
    const e = this.opts.repos.events.list({ project_id: projectId, type: SETUP_HOLD_EVENT, limit: 1 })[0];
    if (!e) return null;
    const data = e.data as { reason?: string; item_id?: string | null };
    return { at: e.ts, reason: data.reason ?? '', itemId: data.item_id ?? null };
  }

  /** The project's active hold, or null when the loop may start runs. */
  heldBy(project: Pick<Project, 'id'>): SetupHold | null {
    const { repos } = this.opts;
    const hold = this.lastHold(project.id);
    if (!hold) return null;
    if (hold.itemId) {
      const item = repos.inbox.get(hold.itemId);
      if (item && (item.status === 'resolved' || (item.answer && item.answer.option !== 'wait'))) return null;
    }
    const resumed = repos.events.list({ project_id: project.id, type: 'project.resumed', limit: 1 })[0];
    if (resumed && resumed.ts > hold.at) return null;
    // A work run that got past setup since (the owner fixed it and started one by hand). Controllers and chats do not
    // count (VM-1300): they get a new started_at each time they wake from sleep, whatever the setup state. So does a
    // work run kept on a usage limit when it resumes (VM-2485): its first start says when it was set up.
    const setUpAt = (r: Run) => (r.started_at ? (r.stamps?.first_started_at ?? r.started_at) : null);
    const past = repos.runs
      .list({ project_id: project.id })
      .some((r) => WORK_MODES.has(r.mode) && (setUpAt(r) ?? '') > hold.at && !isPushDenied(r));
    if (past) return null;
    return hold;
  }

  /**
   * After a run ended: holds the loop on the second identical setup failure in a row. `held` is also true for a setup
   * failure while a hold is already active (a manual run that fails the same way): the hold covers it, so no other
   * monitor (the stall check) reports the same runs again (VM-1806).
   */
  check(ended: Run): { held: boolean } {
    if (!isSetupFailure(ended)) return { held: false };
    const { repos } = this.opts;
    const project = repos.projects.get(ended.project_id);
    if (!project) return { held: false };
    if (this.heldBy(project)) return { held: true };
    const since = this.lastHold(project.id)?.at;
    const recent = repos.runs
      .list({ project_id: project.id })
      .filter((r) => WORK_MODES.has(r.mode) && r.ended_at && (!since || r.created_at > since))
      .sort((a, b) => (b.ended_at! < a.ended_at! ? -1 : b.ended_at! > a.ended_at! ? 1 : 0))
      .slice(0, SETUP_HOLD_AFTER) as Run[];
    const key = setupErrorKey(ended.reason);
    if (
      recent.length < SETUP_HOLD_AFTER ||
      !recent.every((r) => isSetupFailure(r) && setupErrorKey(r.reason) === key)
    ) {
      return { held: false };
    }
    const reason = (ended.reason ?? 'setup failed').slice(0, 2000);
    const denied = isPushDenied(ended) ? pushDeniedRepos(ended.reason) : [];
    let item: InboxItem | null;
    try {
      item =
        this.opts.createItem?.({
          type: 'blocked',
          project_id: project.id,
          title: denied.length
            ? `${project.name}: the credential of ${denied.join(', ')} cannot push`
            : `${project.name}: runs fail before the agent starts`,
          context: denied.length
            ? `The last ${SETUP_HOLD_AFTER} runs did their work, but the remote refused to take the run branch of ` +
              `${denied.join(', ')}: the repo's credential may read but not write (a read-only token or deploy ` +
              `key). Nothing of those runs was merged, so the scheduler holds this project (no new runs) instead ` +
              `of starting the same work again.\n\nError: ${reason}\n\n${pushDeniedFix(denied)}\n\nAnswer ` +
              `"Resume" once it is fixed. The tasks went back to ready without losing an attempt.\n\n` +
              `Runs: ${recent.map((r) => r.id).join(', ')}`
            : `The last ${SETUP_HOLD_AFTER} runs failed in setup with the same error, so the scheduler holds this ` +
              `project (no new runs) instead of retrying every few seconds.\n\nError: ${reason}\n\n` +
              `${setupFixHint(reason)}\n\nAnswer "Resume" once it is fixed (or start a run by hand: a run that gets ` +
              `past setup ends the hold).\n\nRuns: ${recent.map((r) => r.id).join(', ')}`,
          options: [
            { key: 'resume', label: 'Resume' },
            { key: 'wait', label: 'Keep holding' },
          ],
          blocking: false,
          urgency: 'normal',
        }) ?? null;
    } catch {
      item = null;
    }
    this.opts.events?.publish({
      type: SETUP_HOLD_EVENT,
      actor: 'system',
      project_id: project.id,
      summary: `${project.name}: loop held after ${SETUP_HOLD_AFTER} identical setup failures — ${reason.slice(0, 200)}`,
      data: { reason, item_id: item?.id ?? null, runs: recent.map((r) => r.id) } as unknown as JsonObject,
    });
    return { held: true };
  }
}
