/**
 * Issue intake contract (task VM-845, SPEC §17.13): every git provider with issues runs its new issues through the
 * intake rules (VM-843) the same way. A test file calls {@link describeIssueIntakeContract} with a `setup` that hands
 * over a real provider class (GitHub, GitLab, Gitea, Forgejo) on recorded HTTP fixtures (`test/http-fixtures.ts`) or
 * against a self-hosted service in a container (`scripts/it-services.mjs`), with a repo holding two open issues:
 * one by a collaborator and one by an author without any standing on the repo.
 *
 * Checked with the default intake rules: the provider reports the authors, the collaborator's issue becomes a backlog
 * task at once (untrusted external content with the issue URL, VM-844) and gets the task key commented, the stranger's
 * issue waits on an owner card, nothing is decided twice, and no provider error is reported.
 */
import type { GitProvider, Project, Repo } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from './db.js';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { ProviderSync } from '../src/git/provider-sync.js';
import { InboxService } from '../src/inbox/service.js';
import { TaskService } from '../src/tasks/service.js';

export interface IssueIntakeSubject {
  /** The provider under test (its HTTP goes through the fixture or the live service). */
  git: GitProvider;
  /** Clone URL of the repo the issues are in, as a project repo would store it. */
  remote: string;
  /** The collaborator's issue and the stranger's issue (numbers on the provider) with their authors. */
  collaborator: { number: number; author: string };
  stranger: { number: number; author: string };
  /** After the run, e.g. a replayed fixture checking every exchange was used. */
  done?: () => void | Promise<void>;
}

export interface IssueIntakeContractOptions {
  /** The subject; null = not available here (the suite is skipped and says why). */
  setup(): IssueIntakeSubject | null | Promise<IssueIntakeSubject | null>;
  /** Why the suite is skipped when `setup` answers null. */
  skipReason?: string;
}

export function describeIssueIntakeContract(label: string, opts: IssueIntakeContractOptions): void {
  describe(`issue intake contract: ${label}`, () => {
    let mdb: MasterDatabase;
    let project: Project;

    beforeEach(() => {
      mdb = memoryDb();
      project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    });
    afterEach(() => mdb.close());

    it('new issues go through the intake rules: a collaborator’s becomes a task, a stranger’s waits for the owner', async (ctx) => {
      const subject = await opts.setup();
      if (!subject) {
        ctx.skip(opts.skipReason ?? 'no provider for this scenario');
        return;
      }
      const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
      const tasks = new TaskService({ db: mdb, events });
      const inbox = new InboxService({ db: mdb, tasks, events });
      const repo: Repo = mdb.repos.repos.create({
        provider_access: true,
        project_id: project.id,
        name: 'shop',
        role: 'code',
        remote: subject.remote,
        issue_sync: true,
      } as never);
      const sync = new ProviderSync({
        repos: mdb.repos,
        gitFor: { forProject: () => subject.git },
        tasks,
        events,
        inbox: () => inbox,
      });

      const report = await sync.syncProject(project.id);
      expect(report.errors).toEqual([]);
      expect(report).toMatchObject({ tasks_created: 1, issues_pending: 1 });
      const link = (n: number) => mdb.repos.gitLinks.find(repo.id, 'issue', n)!;

      const mine = link(subject.collaborator.number);
      expect(mine).toMatchObject({ intake: 'task', author: subject.collaborator.author });
      const task = mdb.repos.tasks.get(mine.task_ids[0]!)!;
      expect(task).toMatchObject({
        status: 'backlog',
        untrusted: true,
        external_url: mine.url,
        trust_approved_by: null,
      });
      expect(task.source).toMatch(/^external:/);
      expect(task.labels).toContain('issue');

      const theirs = link(subject.stranger.number);
      expect(theirs).toMatchObject({ intake: 'pending', author: subject.stranger.author, task_ids: [] });
      const cards = mdb.repos.inbox.list({ project_id: project.id, type: 'approval' });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ gate: 'issue_intake', status: 'open' });
      expect(cards[0]!.title).toContain(`Issue #${subject.stranger.number}`);

      // Decided once: a second pass creates nothing and raises no second card.
      const again = await sync.syncProject(project.id);
      expect(again.errors).toEqual([]);
      expect(again.tasks_created).toBe(0);
      expect(mdb.repos.inbox.list({ project_id: project.id, type: 'approval' })).toHaveLength(1);
      await subject.done?.();
    });
  });
}
