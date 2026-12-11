// VM-1582: the data migration removes the self-update pipeline the master created on install.sh installs (`self`
// steps, created by system) and leaves any other pipeline, also one the owner named self-update, alone.
import type { PipelineStep } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import {
  DATA_MIGRATIONS,
  removeSystemSelfUpdatePipeline,
  SELF_UPDATE_PIPELINE_MIGRATION_ID,
} from './data-migrations.js';

const base = {
  project_id: null,
  description: '',
  triggers: [{ type: 'manual' as const }],
  rules: { concurrency: 'skip' as const },
  vars: { TAG: '' },
  secrets: [],
};
// The retired target, as an older build stored it.
const selfStep = (action: string) => ({ name: action, target: { self: { action } } }) as unknown as PipelineStep;

describe('VM-1582 self-update pipeline migration', () => {
  it('is registered', () => {
    expect(DATA_MIGRATIONS.map((m) => m.id)).toContain(SELF_UPDATE_PIPELINE_MIGRATION_ID);
  });

  it("removes the system's self-update pipeline with self steps, once", () => {
    const db = memoryDb();
    const p = db.repos.pipelines.create({
      ...base,
      name: 'self-update',
      steps: [selfStep('backup'), selfStep('update'), selfStep('wait')],
      rollback_steps: [selfStep('rollback')],
      created_by: 'system',
    });
    expect(removeSystemSelfUpdatePipeline(db)).toBe(true);
    expect(db.repos.pipelines.get(p.id)).toBeUndefined();
    expect(removeSystemSelfUpdatePipeline(db)).toBe(false);
    db.close();
  });

  it("keeps the owner's own self-update pipeline and other pipelines", () => {
    const db = memoryDb();
    const step = { name: 'update', target: { http: { url: 'http://192.0.2.10/' } } } as PipelineStep;
    const own = db.repos.pipelines.create({
      ...base,
      name: 'self-update',
      steps: [step],
      rollback_steps: [],
      created_by: 'owner',
    });
    expect(removeSystemSelfUpdatePipeline(db)).toBe(false);
    expect(db.repos.pipelines.get(own.id)).toBeDefined();
    db.close();
  });
});
