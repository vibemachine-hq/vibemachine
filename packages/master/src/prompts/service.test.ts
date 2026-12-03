// PromptService.remove (task VM-151): deleting a project prompt override, without the HTTP layer.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../db/index.js';
import { memoryDb } from '../../test/db.js';
import { PromptService } from './service.js';

const owner = { kind: 'owner', actor: 'owner' } as const;
let mdb: MasterDatabase;
let svc: PromptService;
let projectId: string;

beforeEach(() => {
  mdb = memoryDb();
  svc = new PromptService({ db: mdb });
  svc.seedHarness();
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
});
afterEach(() => mdb.close());

describe('PromptService.remove', () => {
  it('drops the override and its versions; effective() and get() fall back to the global prompt', () => {
    svc.put(projectId, 'controller', { body: 'own\n' }, owner);
    svc.put(projectId, 'controller', { body: 'own 2\n' }, owner);
    expect(svc.effective(projectId).find((p) => p.name === 'controller')?.scope).toBe('project');
    const out = svc.remove(projectId, 'controller', owner);
    expect(out.deleted.versions?.map((v) => v.body)).toEqual(['own 2\n', 'own\n']);
    expect(out.effective).toMatchObject({ scope: 'global', name: 'controller' });
    expect(svc.list(projectId)).toEqual([]);
    expect(svc.effective(projectId).find((p) => p.name === 'controller')?.scope).toBe('global');
    expect(svc.get(projectId, 'controller', {}, true).scope).toBe('global');
    // The global prompt itself is untouched.
    expect(svc.get(null, 'controller').version).toBe(1);
  });

  it('404 without an override (the global prompt is never deleted this way); runs are refused', () => {
    expect(() => svc.remove(projectId, 'controller', owner)).toThrow(/not found/);
    svc.put(projectId, 'notes', { body: 'n', agent_editable: true }, owner);
    expect(() => svc.remove(projectId, 'notes', { kind: 'run', actor: 'run:x', runId: 'x', mode: 'dev' })).toThrow(
      /cannot delete/,
    );
    expect(svc.remove(projectId, 'notes', owner).effective).toBeNull();
  });
});
