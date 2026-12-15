/**
 * The one-click fixes of a stuck-placement item (task VM-948), applied when the owner answers it with an option:
 * `allow:<node id>` adds the item's run mode to the node's `runtime.allowed_modes`; `start:<node id>` starts a run of
 * the mode (and lane) on that node now, over its reservations (`force`, VM-177). A fix that worked resolves the item (a
 * still-stuck stream raises a new one after the threshold); one that failed reopens it with the error in its thread.
 * A side stream's item (`design`, VM-504) waits for design variant runs, which are dev runs (VM-1839): `allow` adds
 * `dev` and `start` starts a dev run for the variant that waits now, with its profile (VM-2041).
 */
import {
  configModeOf,
  isSideMode,
  type InboxItem,
  type JsonObject,
  type Node,
  type Project,
  type Run,
  type RunStart,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { DesignVariant } from '../tasks/design-variants.js';
import { ALLOW_OPTION, START_OPTION, parsePlacementWaitKey } from './placement-wait.js';

export interface PlacementWaitFixesOptions {
  repos: Pick<Repositories, 'inbox' | 'projects' | 'nodes'>;
  events?: Pick<EventBus, 'publish'> | undefined;
  /** Adds a mode to the node's allowed modes (NodeService.patch as the owner). */
  allowMode: (node: Node, mode: string) => void;
  /** Starts a run (RunService.start as the owner), a design variant's with its profile. */
  start: (project: Project, body: RunStart, variant?: DesignVariant | null) => Promise<Run>;
  /** The side work a side stream's item waits for now: the first design variant to start (Scheduler designVariants). */
  sideWork?: (project: Project, mode: string) => { task: string; variant: DesignVariant | null } | null;
  /** A system message in the item's thread. */
  note: (item: InboxItem, text: string) => void;
  /** The scheduler forgets the episode, so a stream still stuck raises a new item (Scheduler.forgetWait). */
  forget?: (key: string) => void;
}

export class PlacementWaitFixes {
  constructor(private readonly opts: PlacementWaitFixesOptions) {}

  /** `inbox.answered`: applies the fix of a stuck-placement item's option; other items and answers are left alone. */
  async onAnswered(answered: Pick<InboxItem, 'id'>): Promise<'applied' | 'failed' | 'ignored'> {
    const { repos } = this.opts;
    const item = repos.inbox.get(answered.id);
    const parsed = item?.type === 'health' && item.dedup_key ? parsePlacementWaitKey(item.dedup_key) : null;
    const option = item?.answer?.option ?? '';
    if (!item || !parsed || item.status !== 'answered') return 'ignored';
    const allow = option.startsWith(ALLOW_OPTION);
    if (!allow && !option.startsWith(START_OPTION)) return 'ignored';
    if (item.answer?.by !== 'owner') {
      return this.failed(item, 'only the owner applies these fixes (node settings, forced starts)');
    }
    const node = repos.nodes.get(option.slice((allow ? ALLOW_OPTION : START_OPTION).length));
    const project = repos.projects.get(parsed.projectId);
    if (!node) return this.failed(item, 'the node is gone');
    if (!project) return this.failed(item, 'the project is gone');
    // Research/design run in dev runs (VM-1839, VM-1905): the run mode the node must allow and the start takes.
    const mode = configModeOf(parsed.mode) as NonNullable<RunStart['mode']>;
    try {
      if (allow) {
        this.opts.allowMode(node, mode);
        this.resolve(item, `Allowed ${mode} runs on ${node.name}; the scheduler places the run on its next pass.`);
      } else {
        // A side stream waits for its variant: a plain dev run would never take it (VM-2041).
        const side = isSideMode(parsed.mode) ? (this.opts.sideWork?.(project, parsed.mode) ?? null) : undefined;
        if (side === null) throw new Error(`no ${parsed.mode} variant waits for a run any more`);
        const body: RunStart = {
          mode,
          node: node.id,
          force: true,
          ...(side ? { task: side.task } : {}),
          ...(parsed.laneId ? { lane: parsed.laneId } : {}),
        };
        const run = await (side ? this.opts.start(project, body, side.variant) : this.opts.start(project, body));
        if (run.status === 'failed') throw new Error(run.reason ?? 'the run failed to start');
        this.resolve(item, `Started ${mode} run ${run.id}${side ? ` for ${side.task}` : ''} on ${node.name}.`);
      }
      this.opts.forget?.(item.dedup_key!);
      return 'applied';
    } catch (err) {
      return this.failed(item, err instanceof Error ? err.message : String(err));
    }
  }

  private resolve(item: InboxItem, line: string): void {
    const resolved =
      this.opts.repos.inbox.update(item.id, {
        status: 'resolved',
        context: `${item.context}\n\nFixed: ${line}`.slice(0, 65_536),
      }) ?? item;
    this.opts.events?.publish({
      type: 'inbox.resolved',
      actor: 'system',
      ...(item.project_id ? { project_id: item.project_id } : {}),
      summary: `${item.title} (${line})`,
      data: resolved as unknown as JsonObject,
    });
  }

  /** The fix did not apply: the item opens again (its other fixes stay usable) with why in its thread. */
  private failed(item: InboxItem, why: string): 'failed' {
    const reopened = this.opts.repos.inbox.update(item.id, { status: 'open', answer: null }) ?? item;
    try {
      this.opts.note(reopened, `The fix was not applied: ${why}`);
    } catch {
      // The thread note is best effort; the item is open again either way.
    }
    return 'failed';
  }
}
