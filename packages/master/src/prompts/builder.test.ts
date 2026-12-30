// Prompt builder (task 142): defaults = the built-in harness; every option value renders its block; layers and
// provenance; owner-edited mode prompts keep the added blocks.
import { DEFAULT_CONFIG, type Config } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { renderHarness, type BuilderMode } from './builder.js';
import { HARNESS_DEFAULTS } from './harness.js';
import { effectiveHarness } from './preview.js';

type Builder = Config['prompt_builder'];
const D = DEFAULT_CONFIG.prompt_builder;
type SeededMode = Exclude<BuilderMode, 'research' | 'design'>;
const MODES: SeededMode[] = ['dev', 'test', 'merge'];

/** Options with one mode's settings changed. */
const opts = <M extends SeededMode>(mode: M, patch: Partial<Builder[M]>): Builder => ({
  ...D,
  [mode]: { ...D[mode], ...patch },
});
const render = (mode: BuilderMode, options: Builder) => renderHarness(mode, { options }).text;

describe('renderHarness (task 142)', () => {
  it('research runs (VM-112): title, protocol, the research steps with the write paths (snapshot)', () => {
    const { text, blocks } = renderHarness('research', { options: D });
    // No builder options of its own since VM-1840: the dev ones (nothing forbidden by default) apply.
    expect(blocks.map((b) => b.id)).toEqual(['title', 'protocol', 'steps']);
    expect(text).toContain('`docs/proposals/**`, `docs/research/**`');
    expect(renderHarness('research', { options: D, writePaths: ['notes/**'] }).text).toContain(
      'Write only under `notes/**`',
    );
    expect(text.split('\n').every((l) => l.length <= 120)).toBe(true);
    expect(text).toMatchSnapshot();
  });
  it('default options render the built-in harness byte for byte; same input, same text', () => {
    for (const mode of MODES) {
      expect(render(mode, D)).toBe(HARNESS_DEFAULTS[mode]);
      expect(render(mode, D)).toBe(render(mode, structuredClone(D)));
    }
    expect(renderHarness('dev', { options: D }).blocks.map((b) => b.id)).toEqual([
      'title',
      'protocol',
      'dev.steps',
      'ui_checks',
    ]);
  });

  it('dev and test runs hand checks they cannot do to the owner (task VM-113)', () => {
    for (const mode of ['dev', 'test'] as const) {
      const text = render(mode, D);
      expect(text).toContain('--owner-step "<do> :: <look for> :: <minutes>" --place "<device or site>"');
      // Run evidence first (task VM-1662).
      expect(text).toContain('`vibem test-device ls`, fixtures) and keep an artifact or run-log reference');
      expect(text).toContain('--verified-in docker|test_machine|fixtures|none --evidence "<ref>"');
      expect(text).toContain('(none: `--reason "<why>"`)');
      expect(text).toContain('Never leave a task in review with only "needs the owner/host" in the handoff.');
    }
    // The split (task VM-3124): dev runs name the test run's part, test runs do it or say why not.
    expect(render('dev', D)).toContain('--run-step "<step>"');
    expect(render('test', D)).toContain('--run-cannot "<why>"');
    expect(render('merge', D)).not.toContain('wait-owner');
  });

  it('dev and test runs read an item’s or task’s state before asking the owner about it (task VM-1074)', () => {
    for (const mode of ['dev', 'test'] as const) {
      const text = render(mode, D).replace(/\s+/g, ' ');
      expect(text).toContain(
        'Before asking about an item or task, read its state now (`vibem inbox show <id>`, `vibem task show <KEY>`): ' +
          'never ask for an answer that exists.',
      );
    }
  });

  it('every option value renders its own block text', () => {
    const variants: [SeededMode, Partial<Builder[SeededMode]>, RegExp][] = [
      ['dev', { verification: 'minimal' }, /run\s+only\s+the\s+tests\s+you\s+added\s+or\s+changed/],
      [
        'dev',
        { verification: 'full' },
        /also\s+run\s+the\s+project's\s+full\s+quality\s+gate\s+including\s+its\s+e2e\s+tests[\s\S]*In\s+the\s+handoff\s+list\s+what\s+you\s+ran\./,
      ],
      ['dev', { subagents: 0 }, /## Subagents\nDo not use subagents\./],
      ['dev', { subagents: 3 }, /You may run up to 3 subagents in parallel/],
      ['dev', { subagents: 1 }, /You may run up to 1 subagent in parallel/],
      [
        'dev',
        { forbid: ['docker', 'real_provider_calls'] },
        /## Not allowed in this run\nDo not:\n- start Docker containers\n- call real AI provider/,
      ],
      ['test', { verification: 'queue' }, /1\. Check only the tasks you verify, no full suites/],
      ['test', { may_write_tests: false }, /5\. Do not change tests or product code/],
      ['test', { focus: ['checkout', 'login'] }, /## Focus\nExplore especially:\n- checkout\n- login/],
      ['merge', { ask_owner: 'always' }, /Every conflict that is not purely mechanical goes to the owner/],
      ['merge', { ask_owner: 'never' }, /Never ask the owner: decide product questions yourself/],
      ['merge', { forbid: ['network'] }, /- use the network beyond the project's git remotes/],
    ];
    for (const [mode, patch, re] of variants) {
      const text = render(mode, opts(mode, patch as never));
      expect(text, JSON.stringify(patch)).toMatch(re);
      expect(text).not.toBe(HARNESS_DEFAULTS[mode]);
      // Wrapped steps stay under the 120-column limit of the built-in text.
      expect(
        text.split('\n').every((l) => l.length <= 120),
        JSON.stringify(patch),
      ).toBe(true);
    }
    // UI checks can be turned off.
    expect(render('dev', opts('dev', { ui_checks: 'off' }))).not.toContain('## Web UI checks');
    // Test runs always check the UI (VM-1602): the whole app at `full`, the changed pages at `queue`.
    expect(render('test', D)).toContain('A project without a web UI skips these checks');
    expect(render('test', opts('test', { verification: 'queue' }))).toContain(
      'Check only the pages the tasks you verify changed, not the whole app.',
    );
  });

  it('asks for before/after screenshots only for UI diffs (VM-1777)', () => {
    const dev = render('dev', D);
    const block = dev.slice(dev.indexOf('## Before/after screenshots'));
    expect(block).toMatch(/^## Before\/after screenshots\nOnly when your diff changes web UI code/);
    expect(block).toContain('--shot before|after --width 1280|390 --screen <screen>');
    expect(block).toContain('vibem artifact preview <url> --task <KEY>');
    // Without the dev run's UI checks there is no screenshot request either.
    expect(render('dev', opts('dev', { ui_checks: 'off' }))).not.toContain('--shot');
    // Test runs add their own after shots of UI tasks; merge runs are never asked.
    for (const level of ['full', 'queue'] as const) {
      expect(render('test', opts('test', { verification: level }))).toContain('--shot test --width 1280|390');
    }
    expect(render('merge', D)).not.toContain('--shot');
    for (const mode of ['dev', 'test'] as const) {
      expect(
        render(mode, D)
          .split('\n')
          .every((l) => l.length <= 120),
      ).toBe(true);
    }
  });

  it('each verification level renders its own steps per mode (VM-1602, snapshots)', () => {
    for (const verification of ['minimal', 'targeted', 'full'] as const) {
      const r = renderHarness('dev', { options: opts('dev', { verification }) });
      const steps = r.blocks.find((b) => b.id === 'dev.steps')!;
      expect(steps.options).toEqual(verification === D.dev.verification ? [] : ['prompt_builder.dev.verification']);
      expect(steps.text.split('\n').every((l) => l.length <= 120)).toBe(true);
      expect(steps.text, `dev ${verification}`).toMatchSnapshot();
    }
    const focus = ['checkout'];
    for (const verification of ['queue', 'full'] as const) {
      const r = renderHarness('test', { options: opts('test', { verification, focus }) });
      const ids = r.blocks.map((b) => b.id);
      // Exploration of the focus areas belongs to `full` only.
      expect(ids.includes('focus'), `test ${verification}`).toBe(verification === 'full');
      for (const id of ['test.steps', 'ui_checks']) {
        const block = r.blocks.find((b) => b.id === id)!;
        expect(block.text.split('\n').every((l) => l.length <= 120)).toBe(true);
        expect(block.text, `test ${verification} ${id}`).toMatchSnapshot();
      }
    }
  });

  it('blocks name the options that shaped them; an edited mode prompt keeps the added blocks', () => {
    const r = renderHarness('dev', {
      options: opts('dev', { verification: 'full', forbid: ['sudo'] }),
      rules: { global: { common: 'Global rule.' }, project: { common: 'Project rule.', mode: 'Dev rule.' } },
    });
    expect(r.blocks.map((b) => [b.id, b.options])).toEqual([
      ['title', []],
      ['protocol', []],
      ['dev.steps', ['prompt_builder.dev.verification']],
      ['ui_checks', []],
      ['forbid', ['prompt_builder.dev.forbid']],
      ['rules.global', []],
      ['rules.project', []],
      ['rules.dev.project', []],
    ]);
    expect(r.blocks.at(-1)).toMatchObject({ rule: { name: 'rules.dev', scope: 'project' } });
    expect(r.text).toContain('## Additional instructions (dev runs)\nDev rule.');
    expect(r.text.indexOf('(global)')).toBeLessThan(r.text.indexOf('(project)'));
    const custom = renderHarness('dev', { options: opts('dev', { forbid: ['sudo'] }), custom: '# My own harness' });
    expect(custom.text).toBe(
      '# My own harness\n\n## Not allowed in this run\nDo not:\n- use sudo or run anything as root\nIf the task needs one of them, write the handoff and ask with `vibem ask`.\n',
    );
  });
});

describe('effectiveHarness (task 142)', () => {
  let mdb: MasterDatabase;
  beforeEach(() => {
    mdb = memoryDb();
  });
  afterEach(() => mdb.close());

  it('layers global → project with sources; an edited stored prompt becomes the base', () => {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect(effectiveHarness(mdb.repos, project, 'dev')).toMatchObject({
      text: HARNESS_DEFAULTS.dev,
      base: null,
      project_id: project.id,
    });
    mdb.repos.config.put({ prompt_builder: { dev: { subagents: 2 } } } as never);
    mdb.repos.prompts.put({ project_id: null, name: 'rules', body: 'Global rule.', author: 'owner' } as never);
    mdb.repos.prompts.put({ project_id: project.id, name: 'rules', body: 'Old rule.', author: 'owner' } as never);
    mdb.repos.prompts.put({ project_id: project.id, name: 'rules', body: 'Project rule.', author: 'owner' } as never);
    const p = mdb.repos.projects.update(project.id, {
      config_overrides: { prompt_builder: { dev: { verification: 'full' } } },
    } as never)!;
    const h = effectiveHarness(mdb.repos, p, 'dev');
    expect(h.text).toContain('## Additional instructions (global)\nGlobal rule.');
    expect(h.text).toContain('## Additional instructions (project)\nProject rule.');
    // Each rules block names its prompt, layer and version (VM-1735).
    expect(h.blocks.find((b) => b.id === 'rules.global')).toMatchObject({
      sources: [{ path: 'prompts/rules', source: 'global' }],
      rule: { name: 'rules', scope: 'global', version: 1 },
    });
    expect(h.blocks.find((b) => b.id === 'rules.project')).toMatchObject({
      sources: [{ path: 'prompts/rules', source: 'project' }],
      rule: { name: 'rules', scope: 'project', version: 2 },
    });
    expect(h.blocks.find((b) => b.id === 'dev.steps')?.sources).toEqual([
      { path: 'prompt_builder.dev.verification', source: 'project' },
    ]);
    expect(h.blocks.find((b) => b.id === 'subagents')?.sources).toEqual([
      { path: 'prompt_builder.dev.subagents', source: 'global' },
    ]);
    expect(h.tokens).toBeGreaterThan(500);
    // Context providers and their budgets (task 164).
    const q = mdb.repos.projects.update(project.id, {
      config_overrides: { ...p.config_overrides, context: { code_search_tokens: 0 } },
    } as never)!;
    expect(effectiveHarness(mdb.repos, q, 'dev').context).toEqual([
      {
        name: 'dynamic',
        budget_tokens: 6000,
        where: 'master',
        path: 'context.dynamic_budget_tokens',
        source: 'default',
      },
      { name: 'repo_map', budget_tokens: 1500, where: 'node', path: 'context.repo_map_tokens', source: 'default' },
      { name: 'code_search', budget_tokens: 0, where: 'node', path: 'context.code_search_tokens', source: 'project' },
    ]);
    // Globally only the global layer applies.
    expect(effectiveHarness(mdb.repos, null, 'dev').text).not.toContain('Project rule.');

    // An unedited stored default is not a custom base; an edit is.
    mdb.repos.prompts.put({
      project_id: null,
      name: 'test',
      body: HARNESS_DEFAULTS.test,
      author: 'system',
    } as never);
    expect(effectiveHarness(mdb.repos, p, 'test').base).toBeNull();
    mdb.repos.prompts.put({
      project_id: project.id,
      name: 'test',
      body: '# Our test run',
      author: 'owner',
    } as never);
    const edited = effectiveHarness(mdb.repos, p, 'test');
    expect(edited.base).toEqual({ scope: 'project', version: 1 });
    // Option blocks (2 test sessions by default, VM-1723) follow the edited base, then the layered instructions.
    expect(edited.text).toMatch(
      /^# Our test run\n\n## Other test runs share the review queue\n[\s\S]*\n## Additional instructions \(global\)/,
    );
  });

  it('full machine access (VM-36): every action allowed, its own block, for every work mode', () => {
    const project = mdb.repos.projects.create({ slug: 'root', name: 'Root' });
    mdb.repos.projects.update(project.id, {
      config_overrides: { full_access: true, prompt_builder: { dev: { forbid: ['sudo', 'network'] } } },
    } as never);
    const dev = effectiveHarness(mdb.repos, mdb.repos.projects.get(project.id)!, 'dev');
    expect(dev.text).toContain('## Full machine access');
    expect(dev.text).not.toContain('## Not allowed in this run');
    // research forbids some actions by default; full access lifts them too.
    const research = effectiveHarness(mdb.repos, mdb.repos.projects.get(project.id)!, 'research');
    expect(research.text).toContain('## Full machine access');
    expect(research.text).not.toContain('## Not allowed in this run');
    // Without the mode nothing changes.
    expect(effectiveHarness(mdb.repos, null, 'dev').text).not.toContain('Full machine access');
  });

  it('a test run beside dev (VM-183, workflow.mode parallel) is told others merge meanwhile and to pull; not in direct', () => {
    const project = mdb.repos.projects.create({ slug: 'beside', name: 'Beside' });
    expect(effectiveHarness(mdb.repos, project, 'test').text).not.toContain('Dev runs work beside this test run');
    mdb.repos.projects.update(project.id, { config_overrides: { workflow: { mode: 'parallel' } } } as never);
    const test = effectiveHarness(mdb.repos, mdb.repos.projects.get(project.id)!, 'test').text;
    expect(test).toContain('## Dev runs work beside this test run');
    expect(test).toContain('`workflow.mode` is parallel');
    expect(test).toContain('git pull --rebase');
    expect(effectiveHarness(mdb.repos, project, 'dev').text).not.toContain('Dev runs work beside this test run');
    mdb.repos.projects.update(project.id, { config_overrides: { workflow: { mode: 'direct' } } } as never);
    const p = mdb.repos.projects.get(project.id)!;
    expect(effectiveHarness(mdb.repos, p, 'test').text).not.toContain('Dev runs work beside this test run');
  });

  it('parallel test sessions (VM-333): a test run is told to take tasks only through vibem next; only above 1', () => {
    const project = mdb.repos.projects.create({ slug: 'shared', name: 'Shared' });
    mdb.repos.projects.update(project.id, { config_overrides: { workflow: { max_merge_test_runs: 1 } } } as never);
    const one = mdb.repos.projects.get(project.id)!;
    expect(effectiveHarness(mdb.repos, one, 'test').text).not.toContain('Other test runs share the review queue');
    mdb.repos.projects.update(project.id, { config_overrides: { workflow: { max_merge_test_runs: 2 } } } as never);
    const p = mdb.repos.projects.get(project.id)!;
    expect(effectiveHarness(mdb.repos, p, 'test').text).toContain('## Other test runs share the review queue');
    expect(effectiveHarness(mdb.repos, p, 'dev').text).not.toContain('Other test runs share the review queue');
  });

  it('a pre-merge gate (VM-1706): test runs are told to settle offered gates first; only with gate commands', () => {
    const project = mdb.repos.projects.create({ slug: 'gated', name: 'Gated' });
    expect(effectiveHarness(mdb.repos, project, 'test').text).not.toContain('## Pre-merge gates come first');
    mdb.repos.projects.update(project.id, {
      config_overrides: { merge: { pre_gate: { commands: ['pnpm test'] } } },
    } as never);
    const p = mdb.repos.projects.get(project.id)!;
    expect(effectiveHarness(mdb.repos, p, 'test').text).toContain('## Pre-merge gates come first');
    expect(effectiveHarness(mdb.repos, p, 'test').text).toContain('vibem task pre-gate <hold> passed|failed');
    expect(effectiveHarness(mdb.repos, p, 'dev').text).not.toContain('Pre-merge gates come first');
  });

  it('dev and test prompts have no deploy block any more (VM-991: pipelines replace environments)', () => {
    const project = mdb.repos.projects.create({ slug: 'deploys', name: 'Deploys' });
    for (const mode of ['dev', 'test'] as const) {
      const h = effectiveHarness(mdb.repos, project, mode);
      expect(h.text).not.toContain('## Deploying from this run');
      expect(h.text).not.toContain('vibem deploy');
      expect(h.blocks.find((b) => b.id === 'deploy')).toBeUndefined();
    }
  });

  it('a draft replaces the edited layer only; block texts make up the harness (task 143)', () => {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    mdb.repos.config.put({ prompt_builder: { dev: { subagents: 2 } } } as never);
    mdb.repos.prompts.put({ project_id: null, name: 'rules', body: 'Global rule.', author: 'owner' } as never);
    const saved = effectiveHarness(mdb.repos, project, 'dev');
    expect(`${saved.blocks.map((b) => b.text).join('\n\n')}\n`).toBe(saved.text);
    const draft = effectiveHarness(mdb.repos, project, 'dev', {
      prompt_builder: { dev: { verification: 'full' } },
    });
    expect(draft.text).toContain('Global rule.');
    expect(draft.text).toContain('## Subagents');
    expect(draft.text).not.toBe(saved.text);
    expect(draft.blocks.find((b) => b.id === 'dev.steps')?.sources).toContainEqual({
      path: 'prompt_builder.dev.verification',
      source: 'project',
    });
    // Nothing was saved.
    expect(effectiveHarness(mdb.repos, project, 'dev').text).toBe(saved.text);
    // A global draft drops the saved global layer's builder.
    const globalDraft = effectiveHarness(mdb.repos, null, 'dev', { prompt_builder: null }).text;
    expect(globalDraft).not.toContain('## Subagents');
    // Rules are not part of the builder draft.
    expect(globalDraft).toContain('Global rule.');
    // Invalid drafts throw the config validation error (the route answers 400).
    expect(() =>
      effectiveHarness(mdb.repos, project, 'dev', { prompt_builder: { dev: { verification: 'sometimes' } } }),
    ).toThrow(/verification/);
  });
});

describe('checks by touched path in the dev prompt (VM-1745)', () => {
  let mdb: MasterDatabase;
  beforeEach(() => {
    mdb = memoryDb();
  });
  afterEach(() => mdb.close());

  it('a project map adds its block to dev runs only (also under an edited prompt); none without a map', () => {
    const project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' });
    expect(effectiveHarness(mdb.repos, project, 'dev').text).toBe(HARNESS_DEFAULTS.dev);
    const p = mdb.repos.projects.update(project.id, {
      config_overrides: {
        verification: {
          paths: [
            {
              paths: ['packages/shared/src/config/**'],
              commands: ['pnpm vitest run packages/shared/src/config packages/web/src/pages/settings'],
              e2e: ['e2e/screens-settings.spec.ts'],
            },
          ],
        },
      },
    } as never)!;
    const h = effectiveHarness(mdb.repos, p, 'dev');
    const block = h.blocks.find((b) => b.id === 'path_checks');
    expect(block?.text).toMatchInlineSnapshot(`
      "## Checks by touched path
      This project names checks by the paths a change touches. Before \`vibem task review\`, run the commands of every
      rule your change touches (\`git diff --name-only <merge_to>...HEAD\`), one at a time in the foreground, and list
      them in the handoff with the e2e specs the test run should cover; the review answer names a required command
      your run log does not show.
      - \`packages/shared/src/config/**\` → run: \`pnpm vitest run packages/shared/src/config packages/web/src/pages/settings\`; e2e (test runs): \`e2e/screens-settings.spec.ts\`"
    `);
    expect(block?.sources).toEqual([{ path: 'verification.paths', source: 'project' }]);
    expect(effectiveHarness(mdb.repos, p, 'test').blocks.some((b) => b.id === 'path_checks')).toBe(false);
    // An owner-edited dev prompt keeps the block (it is project data, not wording).
    mdb.repos.prompts.put({ project_id: p.id, name: 'dev', body: 'My own dev prompt.', author: 'owner' } as never);
    expect(effectiveHarness(mdb.repos, p, 'dev').text).toContain('## Checks by touched path');
  });
});
