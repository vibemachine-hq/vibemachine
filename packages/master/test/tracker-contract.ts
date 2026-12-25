/**
 * Tracker contract (task VM-846, SPEC §17.13): every `tracker` facet ({@link TrackerSource}) behaves the same for the
 * provider sync. A test file calls {@link describeTrackerContract} with a `setup` that hands over a real adapter's
 * facet on recorded HTTP fixtures (`test/http-fixtures.ts`) or against a live test site, scoped to a project holding:
 * - issue `open` by a collaborator (someone who may edit the project's issues): open, status mapped to backlog, type
 *   bug and high priority (as labels the sync maps), one comment by its author;
 * - issue `stranger` by someone without any standing on the project: open;
 * - issue `done`: in a done status.
 * Checked: listing and reading, author trust, comments (VibeMachine's own come back marked), status moves both ways
 * (an issue's status maps to a task status; a task status moves the issue), closing with a comment.
 */
import type { TrackerSource } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { mapIssueLabels } from '../src/git/provider-sync.js';
import { VIBEM_MARK } from '../src/runs/merge.js';

export interface TrackerSubject {
  tracker: TrackerSource;
  /** The scope the issues are in (what `tracker.scope` answers for the synced repo `repo`). */
  scope: string;
  repo: string;
  open: { number: number; author: string; title: string };
  stranger: { number: number; author: string };
  done: { number: number };
  /** After the run, e.g. a replayed fixture checking every exchange was used. */
  done_?: () => void | Promise<void>;
}

export interface TrackerContractOptions {
  setup(): TrackerSubject | null | Promise<TrackerSubject | null>;
  skipReason?: string;
}

export function describeTrackerContract(label: string, opts: TrackerContractOptions): void {
  describe(`tracker contract: ${label}`, () => {
    it('lists, reads, comments and moves issues the way the provider sync needs', async (ctx) => {
      const s = await opts.setup();
      if (!s) {
        ctx.skip(opts.skipReason ?? 'no tracker for this scenario');
        return;
      }
      const t = s.tracker;
      expect(
        t.scope({ name: s.repo, remote: 'https://git.example.com/acme/shop.git', project: 'shop', name_trusted: true }),
      ).toMatchObject({ scope: s.scope });

      // Listing: open and done issues, numbers within the scope, mapped statuses, type and priority as labels.
      const issues = await t.listIssues(s.scope);
      const byNumber = new Map(issues.map((i) => [i.number, i]));
      const open = byNumber.get(s.open.number)!;
      expect(open).toMatchObject({ title: s.open.title, state: 'open', author: s.open.author, taskStatus: 'backlog' });
      expect(open.url).toMatch(/^https:\/\//);
      // Type and priority reach the task through the labels the provider sync maps.
      expect(mapIssueLabels(open.labels)).toMatchObject({ type: 'bug', priority: 1 });
      expect(open.body.length).toBeGreaterThan(0);
      const stranger = byNumber.get(s.stranger.number)!;
      expect(stranger).toMatchObject({ state: 'open', author: s.stranger.author });
      expect(byNumber.get(s.done.number)).toMatchObject({ state: 'closed', taskStatus: 'done' });
      expect(await t.getIssue(s.scope, s.open.number)).toMatchObject({ number: s.open.number, url: open.url });
      expect(await t.getIssue(s.scope, 99_999)).toBeNull();

      // Author trust: by account id, never by display name; the collaborator is one, the stranger nobody.
      expect((await t.issueAuthor!(s.scope, open.authorId!)).trust).toBe('collaborator');
      expect((await t.issueAuthor!(s.scope, s.open.author)).trust).toBeNull();
      expect((await t.issueAuthor!(s.scope, stranger.authorId!)).trust).toBeNull();

      // Comments: theirs plain, ours marked when read back.
      const before = await t.listComments(s.scope, s.open.number);
      expect(before).toHaveLength(1);
      expect(before[0]).toMatchObject({ kind: 'comment', author: s.open.author });
      expect(before[0]!.body.startsWith(VIBEM_MARK)).toBe(false);
      await t.commentIssue(s.scope, s.open.number, `${VIBEM_MARK}Tracked in VibeMachine as SHOP-T1.`);
      const after = await t.listComments(s.scope, s.open.number);
      expect(after).toHaveLength(2);
      expect(after[1]!.body).toBe(`${VIBEM_MARK}Tracked in VibeMachine as SHOP-T1.`);
      expect(after[1]!.id).toBeGreaterThan(after[0]!.id);

      // Status out: a task status moves the issue; already there is fine; an unmapped one changes nothing.
      expect(await t.setTaskStatus(s.scope, s.open.number, 'in_progress')).toBe(true);
      expect(await t.getIssue(s.scope, s.open.number)).toMatchObject({ state: 'open', taskStatus: 'in_progress' });
      expect(await t.setTaskStatus(s.scope, s.open.number, 'in_progress')).toBe(true);
      expect(await t.setTaskStatus(s.scope, s.open.number, 'review')).toBe(true);
      expect(await t.getIssue(s.scope, s.open.number)).toMatchObject({ taskStatus: 'review' });
      expect(await t.setTaskStatus(s.scope, s.open.number, 'blocked')).toBe(false);

      // Closing with the task's result: the comment, then the issue in the status the task's maps to.
      await t.commentIssue(s.scope, s.open.number, `${VIBEM_MARK}SHOP-T1 is cancelled in VibeMachine.`, {
        close: true,
        status: 'cancelled',
      });
      expect(await t.getIssue(s.scope, s.open.number)).toMatchObject({ state: 'closed', taskStatus: 'cancelled' });
      await s.done_?.();
    });
  });
}
