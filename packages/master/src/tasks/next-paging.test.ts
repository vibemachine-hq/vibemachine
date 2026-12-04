// tasks/next reads ranked candidates a page at a time (VM-319): a workable task past the first pages is still found,
// counts still see every candidate.
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { TaskService } from './service.js';

describe('next-task candidates in pages (VM-319)', () => {
  it('skips more than a page of blocked candidates to the first workable one', () => {
    const mdb = memoryDb();
    const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    const blocker = mdb.repos.tasks.create({ project_id: project.id, title: 'Blocker', status: 'backlog' } as never);
    // 150 urgent tasks waiting for the blocker rank before the one workable task.
    for (let i = 0; i < 150; i++) {
      mdb.repos.tasks.create({
        project_id: project.id,
        title: `Waits ${i}`,
        priority: 0,
        depends_on: [blocker.id],
      } as never);
    }
    const free = mdb.repos.tasks.create({ project_id: project.id, title: 'Free', priority: 3 } as never);
    const service = new TaskService({ db: mdb });
    expect(service.next(project.id, 'dev').task?.id).toBe(free.id);
    // The ranking itself pages: the second page starts where the first ended.
    const all = mdb.repos.tasks.nextCandidateIds(project.id, 'dev');
    expect(all).toHaveLength(151);
    expect(mdb.repos.tasks.nextCandidateIds(project.id, 'dev', {}, { limit: 64, offset: 64 })).toEqual(
      all.slice(64, 128),
    );
    mdb.close();
  });
});
