// Design variants (VM-504): profiles, names, the split into subtasks and who may take a variant.
import { resolveConfig, type ConfigOverrides } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import { designVariants, isVariant, variantFolder, variantName, variantProfile } from './design-variants.js';
import { TaskService } from './service.js';

const config = (variants: object[]) =>
  resolveConfig({ global: { modes: { design: { variants } } } as ConfigOverrides }).config;
const design = { type: 'design' as const, parent_id: null, labels: [] as string[] };

describe('design variants (VM-504)', () => {
  it('names profiles after their provider, numbers repeats, needs two, and a variants:<n> label cuts the list', () => {
    const c = config([
      { provider: 'claude' },
      { provider: 'codex' },
      { provider: 'claude', name: 'bold' },
      { provider: 'claude' },
    ]);
    expect(designVariants(c, design).map((v) => v.name)).toEqual(['claude', 'codex', 'bold', 'claude-2']);
    expect(designVariants(c, { ...design, labels: ['variants:2'] }).map((v) => v.name)).toEqual(['claude', 'codex']);
    expect(designVariants(c, { ...design, labels: ['variants:1'] })).toEqual([]);
    expect(designVariants(config([{ provider: 'codex' }]), design)).toEqual([]);
    expect(designVariants(c, { ...design, type: 'feature' })).toEqual([]);
    // A variant subtask has none of its own.
    const child = { type: 'design' as const, parent_id: 'p', labels: ['design-variant:codex'] };
    expect(designVariants(c, child)).toEqual([]);
    expect(isVariant(child)).toBe(true);
    expect(variantName(child)).toBe('codex');
    expect(variantProfile(c, { ...design, labels: ['variants:1'] }, child)).toMatchObject({ provider: 'codex' });
    expect(variantProfile(config([]), design, child)).toBeNull();
    expect(variantFolder({ key: 'VM-9' }, 'codex')).toBe('docs/design/proposals/VM-9/codex/');
  });

  it('variantWork splits a ready design once; only the run started for a variant takes it', () => {
    const mdb = memoryDb();
    const project = mdb.repos.projects.create({ slug: 'p', name: 'P' });
    mdb.repos.config.put({ modes: { design: { variants: [{ provider: 'claude' }, { provider: 'codex' }] } } } as never);
    const service = new TaskService({ db: mdb });
    const dep = mdb.repos.tasks.create({ project_id: project.id, title: 'Research first', type: 'research' } as never);
    const parent = mdb.repos.tasks.create({
      project_id: project.id,
      title: 'Inbox',
      type: 'design',
      depends_on: [dep.id],
    } as never);
    // A design waiting for its dependency is not split; nor offered.
    expect(service.variantWork(project.id)).toEqual([]);
    mdb.repos.tasks.update(dep.id, { status: 'done' });
    // Not split yet: no design run takes the parent itself.
    expect(service.next(project.id, 'design', { explain: true }).reason).toMatch(/drawn in variants/);
    expect(service.variantWork(project.id, true).map((w) => w.task.key)).toEqual([parent.key]);
    expect(mdb.repos.tasks.children(parent.id)).toEqual([]);
    const work = service.variantWork(project.id);
    expect(work.map((w) => w.variant?.name)).toEqual(['claude', 'codex']);
    expect(work[0]!.task).toMatchObject({ parent_id: parent.id, type: 'design', depends_on: [dep.id] });
    expect(service.variantWork(project.id)).toHaveLength(2); // split once
    expect(mdb.repos.tasks.children(parent.id)).toHaveLength(2);
    expect(service.next(project.id, 'design', { explain: true }).reason).toMatch(/only the run started for it/);
    const run = mdb.repos.runs.create({
      project_id: project.id,
      mode: 'design',
      provider: 'codex',
      model: 'm',
      effort: 'low',
      task_ids: [work[1]!.task.id],
    } as never);
    expect(service.next(project.id, 'design', { runId: run.id }).task?.id).toBe(work[1]!.task.id);
    // Held by its active run: only the other variant is still to start.
    expect(service.variantWork(project.id).map((w) => w.variant?.name)).toEqual(['claude']);
    mdb.close();
  });
});
