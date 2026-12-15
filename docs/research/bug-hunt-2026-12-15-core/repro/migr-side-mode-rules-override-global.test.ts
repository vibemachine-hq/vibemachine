// VM-1993: VM-1840's migrateSideModes turns a project layer's `modes.research|design.model/effort` into a model rule
// and writes `model_policy.rules = [that rule, ...DEFAULT_CONFIG rules]` into the PROJECT layer when it had none.
// Arrays replace in the merge, so the owner's own global `model_policy.rules` stop applying to that project and the
// built-in rules come back. Expected: "Each layer … is read on its own, so inheritance keeps its meaning" and "nothing
// is silently reinterpreted" (merge.ts migrateConfigLayer doc, VM-1601 / migrate.ts); the project keeps the global rules.
import { describe, expect, it } from 'vitest';
import { resolveConfig } from '../../../../packages/shared/src/config/merge.js';
import { sweepConfigLayers } from '../../../../packages/master/src/config/migrate.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const OWNER_RULE = {
  when: { modes: ['dev'], labels: ['ui'] },
  set: { effort: 'high' },
  reason: 'ui work: more effort',
};
const GLOBAL = { model_policy: { rules: [OWNER_RULE] } };
/** A project layer stored before VM-1840: research tasks of this project ran on sonnet. */
const PROJECT = { modes: { research: { model: 'claude-sonnet-5-5' } } };

const reasons = (rules: { reason?: string }[]) => rules.map((r) => r.reason);

describe('VM-1993 research/design model of a project layer and the global model rules', () => {
  it("read path: the owner's global rule still applies to the project's dev runs", () => {
    const before = resolveConfig({ global: GLOBAL as never }).config.model_policy.rules;
    expect(reasons(before)).toEqual(['ui work: more effort']);
    const rules = resolveConfig({ global: GLOBAL as never, project: PROJECT as never }).config.model_policy.rules;
    // The research model becomes a rule; the inherited global rule stays; no built-in rule the owner removed returns.
    expect(reasons(rules)).toContain('ui work: more effort');
    expect(reasons(rules)).not.toContain('size S: cheaper model');
  });

  it("startup sweep: the stored project layer does not replace the global rules with the built-in ones", () => {
    const db = memoryDb();
    db.repos.config.put(GLOBAL as never);
    const p = db.repos.projects.create({ slug: 'shop', name: 'Shop' });
    db.repos.projects.update(p.id, { config_overrides: PROJECT as never });
    sweepConfigLayers({ repos: db.repos, transaction: db.transaction, now: Date.now });
    const stored = db.repos.projects.get(p.id)!.config_overrides;
    const rules = resolveConfig({ global: db.repos.config.get()!.data as never, project: stored as never }).config
      .model_policy.rules;
    expect(reasons(rules), `stored project layer ${JSON.stringify(stored)}`).toContain('ui work: more effort');
    db.close();
  });
});
