// The generated permissions section of run prompts (task VM-902).
import { effectivePermissions } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { assembleContext } from './context.js';
import { permissionsSummary } from './permissions-summary.js';

describe('permissionsSummary (task VM-902)', () => {
  it('shipped defaults: may / may not grouped, whole groups once, no ask line, no changes line', () => {
    const text = permissionsSummary('test', effectivePermissions({}, 'test'), { runId: 'R1' });
    expect(text).toMatch(/^## Your permissions \(Test runs\)\nFixed at this run’s start/);
    expect(text).toContain('`vibem permissions show --run R1`');
    expect(text).toContain('- May: tasks (read, create, note, edit,');
    // Test runs verify, dev runs do not.
    expect(text).toMatch(/- May: tasks \([^)]*verify/);
    expect(text).toMatch(/- May not: tasks \(create_bulk, start, release, review,/);
    expect(text).toContain('safety (all)');
    expect(text).not.toContain('Must ask');
    expect(text).not.toContain('Changed by the owner');
  });

  it('owner changes: ask line with the confirmation repeat, the changes with their layer', () => {
    const layers = {
      global: { dev: { tasks: { release: 'allow' as const } } },
      project: { dev: { git: { push_own: 'ask' as const }, secrets: { '*': 'deny' as const } } },
    };
    const text = permissionsSummary('dev', effectivePermissions(layers, 'dev'), { runId: 'R2' });
    expect(text).toMatch(/- May: tasks \([^)]*release/);
    expect(text).toContain('- Must ask: git (push_own).');
    expect(text).toContain('the master runs exactly that call once as you');
    expect(text).toContain('secrets (all)');
    expect(text).toContain(
      '- Changed by the owner from the defaults: tasks.release deny → allow (global), git.push_own allow → ask (project), secrets.use allow → deny (project).',
    );
  });

  it('controllers: live, the role to show', () => {
    const text = permissionsSummary('global_controller', effectivePermissions({}, 'global_controller'), { live: true });
    expect(text).toContain('## Your permissions (Global controller)\nAs configured now');
    expect(text).toContain('`vibem permissions show --role global_controller`');
  });

  it('controllers bring a denied right to the owner, runs file a controller request (VM-924)', () => {
    for (const role of ['global_controller', 'project_controller'] as const) {
      const text = permissionsSummary(role, effectivePermissions({}, role), { live: true });
      expect(text).not.toContain('controller request');
      expect(text).toMatch(
        /- May not: .*tell the owner what and why .*`vibem ask`.*only the owner changes permissions/,
      );
    }
    const dev = permissionsSummary('dev', effectivePermissions({}, 'dev'), { runId: 'R4' });
    expect(dev).toMatch(/- May not: .*say so in the handoff and file `vibem controller request`/);
  });

  it('goes into the stable part of the prompt, after the harness and before the project state', () => {
    const ctx = assembleContext({
      run: { id: 'R3', mode: 'dev' },
      project: { name: 'Shop', slug: 'shop' },
      harness: '# Harness',
      permissions: permissionsSummary('dev', effectivePermissions({}, 'dev'), { runId: 'R3' }),
      state: { id: 'S', body: 'state body' } as never,
      task: null,
      answers: [],
      memory: [],
      lastSummary: null,
      budgetTokens: 4000,
    });
    expect(ctx.sections.map((s) => s.name).slice(0, 4)).toEqual(['harness', 'permissions', 'state', 'run']);
    expect(ctx.prompt.indexOf('## Your permissions')).toBeLessThan(ctx.prompt.indexOf('## Project state'));
    // Short: a few hundred tokens.
    expect(ctx.sections.find((s) => s.name === 'permissions')!.tokens).toBeLessThan(600);
  });
});
