// Pipelines page model (task VM-990): drafts, what a save sends, YAML documents, text editors, runs and routes.
import {
  PipelineGitTarget,
  type Pipeline,
  type PipelineRun,
  type PipelineRunStep,
  type PipelineStep,
} from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import {
  agentCostText,
  agentInputChoices,
  DEFAULT_AGENT_TOKEN_CAP,
  defaultTarget,
  typicalUsage,
  blankDraft,
  cleanStep,
  conditionsText,
  defaultRerunStep,
  draftAfterSave,
  draftFromDoc,
  draftJson,
  draftOf,
  gitActionPatch,
  headersText,
  isActiveRun,
  kvText,
  lineProblems,
  linesProblem,
  bodyHelp,
  bodyText,
  parseBody,
  linesText,
  moveItem,
  newStep,
  runTriggerTask,
  targetEntity,
  parseConditions,
  parseDraftJson,
  parseHeaders,
  parseKv,
  pathLabel,
  pipelineRemoved,
  problemList,
  problemsOf,
  rerunnableSteps,
  runTriggerText,
  sameDraft,
  saveBody,
  stepSummary,
  targetKind,
  mergeNewer,
  newTrigger,
  openClashes,
  rebaseDraft,
  triggerText,
  viewOf,
  withTargetKind,
  yamlDoc,
  yamlErrorParts,
  type Draft,
  changedCount,
  rulesText,
  varsText,
} from './model.js';

const pipeline: Pipeline = {
  id: '01M98B0895B7Y725YHGCHNGT2E',
  version: 3,
  project_id: '01M98B0895B7Y725YHGCHNGT2F',
  name: 'deploy-web',
  description: 'Deploys the web app',
  enabled: true,
  triggers: [{ type: 'merge', repo: 'web' }],
  rules: { concurrency: 'replace' },
  vars: { APP_URL: 'https://app.example.com' },
  builds: [{ name: 'app', package: 'com.example.app', channel: 'stable' }],
  secrets: [{ env: 'DEPLOY_KEY', secret: 'WEB_DEPLOY_KEY' }],
  steps: [
    { name: 'build', target: { node: { repos: ['web'] } }, run: 'scripts/build.sh' },
    { name: 'check', target: { http: { method: 'GET', url: 'https://app.example.com/health' } } },
  ],
  rollback_steps: [],
  approval: false,
  runs_may_run: false,
  created_by: 'owner',
  created_at: '2026-12-07T10:00:00.000Z',
  updated_at: '2026-12-07T10:00:00.000Z',
};

function step(name: string, status: PipelineRunStep['status'], extra: Partial<PipelineRunStep> = {}): PipelineRunStep {
  return {
    name,
    phase: 'main',
    target: 'node',
    status,
    attempts: 1,
    exit_code: null,
    started_at: null,
    ended_at: null,
    duration_ms: null,
    outputs: {},
    error: null,
    ...extra,
  };
}

describe('pipelines page model (VM-990)', () => {
  it('starts a project pipeline with a node command step and a global one with an ssh step (scripts first)', () => {
    const p = blankDraft(false);
    expect(p.triggers).toEqual([{ type: 'manual' }]);
    expect(p.steps[0]).toMatchObject({ name: 'build', target: { node: {} }, run: '' });
    expect(p.approval).toBe(false);
    expect(blankDraft(true).steps[0]!.target).toHaveProperty('ssh');
    expect(newStep(p.steps, false).name).toBe('step-2');
  });

  it('sends every definition field, empty optional ones left out', () => {
    const d = draftOf(pipeline);
    d.steps = [
      ...d.steps,
      { name: 'ship', target: { ssh: { host: '192.0.2.10', user: '', key_secret: '' } }, run: './up.sh', env: {} },
    ];
    d.secrets = [...d.secrets, { env: '', secret: '' }];
    d.builds = [...d.builds, { name: '', package: '', channel: 'stable' }];
    const body = saveBody(d);
    expect(Object.keys(body).sort()).toEqual(
      [
        'approval',
        'builds',
        'description',
        'enabled',
        'name',
        'rollback_steps',
        'rules',
        'runs_may_run',
        'secrets',
        'steps',
        'triggers',
        'vars',
      ].sort(),
    );
    expect(body.steps[2]).toEqual({ name: 'ship', target: { ssh: { host: '192.0.2.10' } }, run: './up.sh' });
    expect(body.secrets).toEqual([{ env: 'DEPLOY_KEY', secret: 'WEB_DEPLOY_KEY' }]);
    expect(body.builds).toEqual([{ name: 'app', package: 'com.example.app', channel: 'stable' }]);
    // A node target with nothing set stays a node target; an http step never sends a command.
    expect(cleanStep({ name: 'a', target: { node: {} }, run: 'x' })).toEqual({
      name: 'a',
      target: { node: {} },
      run: 'x',
    });
    expect(cleanStep({ name: 'b', target: { http: { url: 'https://x.example.com' } }, run: 'nope' })).toEqual({
      name: 'b',
      target: { http: { url: 'https://x.example.com' } },
    });
  });

  it('keeps empty values the user wrote: env, headers, JSON body, workflow inputs, conditions (VM-2582)', () => {
    const steps = [
      { name: 'a', target: { node: {} }, run: 'x', env: { DEBUG: '', MODE: 'fast' } },
      { name: 'b', target: { node: {} }, run: 'x', env: parseKv('ONLY=') },
      {
        name: 'c',
        target: {
          http: { method: 'POST', url: 'https://x.example.com', headers: { 'X-A': '' }, body: { note: '', tags: [] } },
        },
      },
      { name: 'd', target: { http: { url: 'https://x.example.com', body: {} } } },
      { name: 'e', target: { git: { action: 'run_ci', workflow: 'ci.yml', ref: 'main', inputs: { tag: '' } } } },
    ] as PipelineStep[];
    const rules = { if: { 'data.label': '', 'data.to': ['', 'done'] } };
    const d = { ...draftOf(pipeline), steps, rollback_steps: [steps[0]!], rules };
    const body = saveBody(d);
    expect(body.steps).toEqual(steps);
    expect(body.rollback_steps).toEqual([steps[0]]);
    expect(body.rules).toEqual(rules);
    // The YAML view keeps them too, and adding or removing an empty variable is an edit.
    expect(sameDraft(draftFromDoc(JSON.parse(JSON.stringify(yamlDoc(d))), false), d)).toBe(true);
    expect(sameDraft({ ...d, steps: [{ ...steps[0]!, env: { MODE: 'fast' } }, ...steps.slice(1)] }, d)).toBe(false);
  });

  it('switches a step’s target, keeping the command between command targets', () => {
    const s: PipelineStep = { name: 'a', target: { node: {} }, run: 'make' };
    expect(withTargetKind(s, 'ssh')).toEqual({ name: 'a', target: { ssh: { host: '' } }, run: 'make' });
    expect(withTargetKind(s, 'http')).toEqual({ name: 'a', target: { http: { method: 'GET', url: '' } } });
    expect(withTargetKind(s, 'node')).toBe(s);
  });

  it('writes the YAML document without empty fields and reads it back with defaults for missing keys', () => {
    const d = draftOf(pipeline);
    const doc = yamlDoc(d);
    expect(doc).not.toHaveProperty('approval');
    expect(doc).not.toHaveProperty('rollback_steps');
    expect(doc.name).toBe('deploy-web');
    const back = draftFromDoc(JSON.parse(JSON.stringify(doc)), false);
    expect(sameDraft(back, d)).toBe(true);
    // A key removed in the YAML is removed on save.
    const { vars: _vars, ...withoutVars } = doc;
    expect(draftFromDoc(withoutVars, false).vars).toEqual({});
    expect(() => draftFromDoc({ name: 'x', stpes: [] }, false)).toThrow('unknown field: stpes');
    expect(() => draftFromDoc(['x'], false)).toThrow('mapping');
  });

  it('notices edits', () => {
    const d = draftOf(pipeline);
    expect(sameDraft(d, draftOf(pipeline))).toBe(true);
    expect(sameDraft({ ...d, approval: true }, d)).toBe(false);
  });

  it('moves steps', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveItem(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
    expect(moveItem(['a', 'b', 'c'], 1, 9)).toEqual(['a', 'c', 'b']);
    expect(moveItem(['a', 'b'], 0, 0)).toEqual(['a', 'b']);
  });

  it('parses key=value, headers with secret references and typed conditions', () => {
    expect(parseKv('A=1\n\nB=x=y\nnoeq\n=v')).toEqual({ A: '1', B: 'x=y' });
    expect(kvText({ A: '1', B: 'x=y' })).toBe('A=1\nB=x=y');
    const h = parseHeaders('Authorization: secret:DEPLOY_TOKEN\nX-Mode: fast: yes');
    expect(h).toEqual({ Authorization: { secret: 'DEPLOY_TOKEN' }, 'X-Mode': 'fast: yes' });
    expect(headersText(h)).toBe('Authorization: secret:DEPLOY_TOKEN\nX-Mode: fast: yes');
    const c = parseConditions('data.to = verified, done\ndata.n = 3\ndata.ok = true\ndata.x = null');
    expect(c).toEqual({ 'data.to': ['verified', 'done'], 'data.n': 3, 'data.ok': true, 'data.x': null });
    expect(conditionsText(c)).toBe('data.to = verified, done\ndata.n = 3\ndata.ok = true\ndata.x = null');
  });

  it('a variable with several lines survives an edit of another one (VM-2617)', () => {
    const env = { CERT: '-----BEGIN-----\nabc="x"\\y\n-----END-----\n', B: '2' };
    const text = kvText(env);
    expect(text.split('\n')).toHaveLength(2);
    expect(parseKv(text)).toEqual(env);
    expect(parseKv(`${text}1\nC=3`)).toEqual({ ...env, B: '21', C: '3' });
    // Every value reads back as it was, also one that looks quoted; ordinary quotes stay part of the value.
    for (const v of ['"a"', '"a\\nb"', ' "a\\nb"', '"\\"a\\\\nb\\""', '"', '', 'a\r\nb', '\n', '{"a":"\\n"}'])
      expect(parseKv(kvText({ A: v }))).toEqual({ A: v });
    expect(kvText({ A: '"a"' })).toBe('A="a"');
  });

  it('an edit of one condition keeps the texts of the others (VM-2616)', () => {
    const cond = { 'data.title': 'done, but slow', 'data.key': '42', 'data.error': '' };
    expect(parseConditions(`${conditionsText(cond)}\ndata.n = 3`)).toEqual({ ...cond, 'data.n': 3 });
  });

  it('keeps a condition value as typed when a number would change it (VM-2617)', () => {
    expect(parseConditions('data.v = 2.05\ndata.w = 2.10\ndata.n = 0042\ndata.sha = 0042ab, 7')).toEqual({
      'data.v': 2.05,
      'data.w': '2.10',
      'data.n': '0042',
      'data.sha': ['0042ab', 7],
    });
    let text = '';
    for (const c of 'data.version = 2.05') text = linesText(parseConditions(text + c), conditionsText);
    expect(text).toBe('data.version = 2.05');
  });

  it('a JSON object body stays JSON as it is typed, other bodies are text and say so (VM-2686)', () => {
    const typedText = `${bodyText({ text: 'deployed' })} `;
    const body = parseBody(typedText);
    expect(body).toEqual({ text: 'deployed' });
    expect(bodyText(body)).toBe(typedText);
    expect(JSON.stringify(body)).toBe('{"text":"deployed"}');
    expect(bodyHelp(body, {})).toBe('Sent as application/json.');
    expect(bodyHelp(body, { 'Content-Type': 'application/vnd.x+json' })).toContain('your Content-Type');
    for (const t of ['', 'hello', '{"a":', '[1]', '"a"', 'null', '{"n": {{vars.N}}}', '{"id": 12345678901234567890}'])
      expect(parseBody(t)).toBe(t);
    expect(bodyHelp('hello', undefined)).toContain('Sent as text, not as application/json');
    expect(bodyHelp('a=1', { 'content-type': 'application/x-www-form-urlencoded' })).toContain('your Content-Type');
  });

  it('names the first line it cannot read and keeps the typed text (VM-2580)', () => {
    expect(linesProblem(parseConditions('data.branch: main'))).toMatch(/^Line 1: write path = value/);
    expect(linesProblem(parseConditions('data.to = done\n\ndata.n ='))).toMatch(/^Line 3: data.n needs a value/);
    expect(linesProblem(parseConditions('data.to = a,'))).toMatch(/needs a value/);
    expect(linesProblem(parseKv('A=1\nREGION eu-west-1'))).toBe('Line 2: write KEY=value');
    expect(linesProblem(parseKv('=v'))).toBe('Line 1: write KEY=value');
    expect(linesProblem(parseHeaders('Accept json'))).toBe('Line 1: write Name: value');
    expect(linesProblem(parseKv('A=1\n\nB=\n'))).toBeNull();
    expect(linesProblem({ A: '1' })).toBeNull();
    expect(linesProblem(undefined)).toBeNull();
    expect(linesText(parseKv('A=1\nREGION eu'), kvText)).toBe('A=1\nREGION eu');
    expect(linesText({ A: '1' }, kvText)).toBe('A=1');
  });

  it('a draft lists its unreadable lines, also of steps, and counts as edited (VM-2580)', () => {
    const d = draftOf(pipeline);
    expect(lineProblems(d)).toEqual([]);
    const bad = {
      ...d,
      vars: parseKv(`${kvText(d.vars)}\nREGION eu`),
      rules: { ...d.rules, if: parseConditions('data.branch: main') as never },
      steps: d.steps.map((s, i) => (i === 0 ? { ...s, env: parseKv('nope') } : s)),
    };
    expect(sameDraft(bad, d)).toBe(false);
    expect(lineProblems(bad)).toEqual([
      'Conditions, line 1: write path = value (e.g. data.branch = main)',
      expect.stringMatching(/^Variables, line \d+: write KEY=value$/),
      `Step ${d.steps[0]!.name}: Env, line 1: write KEY=value`,
    ]);
    // The problem moves with its step.
    expect(lineProblems({ ...bad, steps: moveItem(bad.steps, 0, 1) })).toHaveLength(3);
  });

  it('summarises triggers and steps in one line', () => {
    // A new task trigger fires for every finished task, not only those with owner review (VM-2603).
    expect(newTrigger('task')).toEqual({ type: 'task', to: 'done' });
    expect(triggerText({ type: 'merge', repo: 'web' })).toBe('merge into web');
    expect(triggerText({ type: 'task', to: 'verified', labels: ['deploy'] })).toBe('task verified [deploy]');
    expect(triggerText({ type: 'tag', pattern: 'v*' })).toBe('tag v*');
    // In words like Automations › Schedules; an uncommon expression stays raw (VM-1252).
    expect(triggerText({ type: 'schedule', cron: '0 3 * * *' })).toBe('every day at 03:00');
    expect(triggerText({ type: 'schedule', cron: '7 3 1-7 * 1' })).toBe('schedule 7 3 1-7 * 1');
    // A completed CI workflow run (VM-1845).
    expect(triggerText({ type: 'ci', workflow: 'nightly.yml', branch: 'develop', conclusion: 'success' })).toBe(
      'CI nightly.yml on develop: success',
    );
    expect(triggerText({ type: 'ci', workflow: 'Nightly' })).toBe('CI Nightly finished');
    expect(stepSummary(pipeline.steps[0]!)).toBe('any node: scripts/build.sh');
    expect(stepSummary(pipeline.steps[1]!)).toBe('GET https://app.example.com/health');
    expect(
      stepSummary({ name: 'd', target: { ssh: { host: '192.0.2.10', user: 'deploy' } }, run: './up.sh\nmore' }),
    ).toBe('deploy@192.0.2.10: ./up.sh');
  });

  it('shows the expected token cost of agent steps only', () => {
    expect(agentCostText(pipeline.steps[0]!)).toBeNull();
    expect(
      agentCostText({ name: 'a', target: { agent: { mode: 'test', instruction: 'check', token_cap: 200000 } } }),
    ).toContain('up to 200,000 tokens');
    expect(agentCostText({ name: 'a', target: { agent: { mode: 'test', instruction: 'check' } } })).toContain(
      'No token cap: the step is skipped',
    );
  });

  it('adds what a typical run of the mode uses, and warns when it is above the cap (VM-1192)', () => {
    const typical = typicalUsage('test', { runs: 5, active: 1, input: 300_000, output: 50_000, cache_write: 50_000 });
    expect(typical).toEqual({ mode: 'test', tokens: 100_000, runs: 4 });
    expect(typicalUsage('test', { runs: 1, active: 1, input: 0, output: 0, cache_write: 0 })).toBeNull();
    expect(typicalUsage('test', undefined)).toBeNull();
    const step = (cap: number) => ({
      name: 'a',
      target: { agent: { mode: 'test' as const, instruction: 'x', token_cap: cap } },
    });
    expect(agentCostText(step(200_000), typical)).toBe(
      "Expected cost: up to 200,000 tokens (the step's cap). A typical test run here uses about 100,000 tokens " +
        '(4 runs, last 30 days). Skipped when the account has less headroom.',
    );
    expect(agentCostText(step(50_000), typical)).toContain('the cap may stop it before it is done');
  });

  it('starts agent steps with a cap and offers vars and earlier steps as inputs (VM-1192)', () => {
    expect(defaultTarget('agent')).toEqual({
      agent: { mode: 'test', instruction: '', token_cap: DEFAULT_AGENT_TOKEN_CAP },
    });
    expect(agentInputChoices({ URL: 'u', A: 'a' }, pipeline.steps)).toEqual([
      'A',
      'URL',
      ...pipeline.steps.map((s) => `${s.name}.`),
    ]);
  });

  it('offers Rerun from here on steps after which every earlier step succeeded, on ended runs only', () => {
    const run = {
      status: 'failed' as const,
      steps: [step('build', 'succeeded'), step('deploy', 'failed'), step('check', 'skipped')],
    };
    expect([...rerunnableSteps(run)]).toEqual(['build', 'deploy']);
    expect(defaultRerunStep(run)).toBe('deploy');
    expect(rerunnableSteps({ ...run, status: 'running' }).size).toBe(0);
    const copied = {
      status: 'succeeded' as const,
      steps: [step('build', 'skipped', { error: 'not run: outputs copied from run X' }), step('deploy', 'succeeded')],
    };
    expect([...rerunnableSteps(copied)]).toEqual(['build', 'deploy']);
    expect(defaultRerunStep(copied)).toBeNull();
    expect(isActiveRun({ status: 'waiting_window' })).toBe(true);
    expect(isActiveRun({ status: 'cancelled' })).toBe(false);
  });

  it('describes a run’s trigger', () => {
    const r = { created_by: 'owner', trigger: { type: 'manual', event_seq: null, ref: null, sha: null, data: {} } };
    expect(runTriggerText(r as Pick<PipelineRun, 'trigger' | 'created_by'>)).toBe('manual by owner');
    const m = { ...r, trigger: { type: 'merge', event_seq: 42, ref: 'main', sha: 'abcdef1234', data: {} } };
    expect(runTriggerText(m as Pick<PipelineRun, 'trigger' | 'created_by'>)).toBe('merge main @ abcdef1 (event 42)');
  });

  it('maps paths below the page to views', () => {
    expect(viewOf('')).toEqual({ kind: 'list' });
    expect(viewOf('_new')).toEqual({ kind: 'new' });
    expect(viewOf('deploy-web')).toEqual({ kind: 'pipeline', name: 'deploy-web', tab: 'editor' });
    expect(viewOf('deploy-web/runs')).toEqual({ kind: 'pipeline', name: 'deploy-web', tab: 'runs' });
    expect(viewOf('deploy-web/runs/01ABC')).toEqual({ kind: 'run', name: 'deploy-web', runId: '01ABC' });
  });

  it('reads the problems of a 400', () => {
    expect(problemsOf({ details: { problems: ['steps.0.run: required', 'name: taken'] } })).toHaveLength(2);
    expect(problemsOf(new Error('x'))).toBeNull();
    expect(
      problemsOf({
        details: [
          { path: 'body.steps.0.target.ssh.host', message: 'Invalid input: expected string, received undefined' },
          { path: 'body.name', message: 'expected a lower-case name' },
          // The master's wording since VM-1770.
          { path: 'body.steps.0.run', message: 'required (expected string)' },
        ],
      }),
    ).toEqual(['steps.0.target.ssh.host: required', 'name: expected a lower-case name', 'steps.0.run: required']);
  });

  it('says the problems in words with the field each names (VM-1820)', () => {
    const draft = {
      steps: [{ name: 'deploy', target: { ssh: {} } }],
      rollback_steps: [{ name: '', target: { node: {} } }],
    } as unknown as Draft;
    const err = {
      details: [
        { path: 'body.steps.0.target.ssh.host', message: 'Invalid input: expected string, received undefined' },
        { path: 'body.name', message: 'expected a lower-case name' },
      ],
    };
    expect(problemList(err, draft)).toEqual([
      { path: 'steps.0.target.ssh.host', text: 'Step 1 "deploy": Host is required' },
      { path: 'name', text: 'Name: expected a lower-case name' },
    ]);
    expect(
      problemList({ details: { problems: ['rollback_steps.0: needs a target', 'the master is busy'] } }, draft),
    ).toEqual([
      { path: 'rollback_steps.0', text: 'Rollback step 1: needs a target' },
      { path: null, text: 'the master is busy' },
    ]);
    // The pipeline checks write `steps[0]` (the master's own problems, not the request schema's).
    expect(problemList({ details: { problems: ['steps[0]: a node step needs run (the command)'] } }, draft)).toEqual([
      { path: 'steps.0', text: 'Step 1 "deploy": a node step needs run (the command)' },
    ]);
    expect(problemList(new Error('x'))).toBeNull();
    expect(pathLabel('steps.2.target.agent.inputs.1')).toBe('Step 3: Inputs 2');
    expect(pathLabel('triggers.0.cron')).toBe('Triggers 1 › Cron');
    expect(pathLabel('runs_may_run')).toBe('Runs may run');
  });
});

describe('git steps (VM-1359)', () => {
  it('are recognised, summarised, created as a merge and saved without empty fields', () => {
    const merge = {
      name: 'merge',
      target: { git: { action: 'merge', from: 'develop', into: 'main' } },
    } as PipelineStep;
    expect(targetKind(merge.target)).toBe('git');
    expect(stepSummary(merge)).toBe('merge develop → main');
    const tag = { name: 'tag', target: { git: { action: 'tag', name: 'v1', ref: 'main' } } } as PipelineStep;
    expect(stepSummary(tag)).toBe('tag v1 at main');
    const ci = { name: 'ci', target: { git: { action: 'check_ci', ref: 'develop' } } } as PipelineStep;
    expect(stepSummary(ci)).toBe('CI of develop');
    const read = {
      name: 'version',
      target: { git: { action: 'read_file', ref: 'develop', path: 'package.json', field: 'version' } },
    } as PipelineStep;
    expect(stepSummary(read)).toBe('read package.json version of develop');
    const free = { name: 'free', target: { git: { action: 'check_tag', name: 'v1' } } } as PipelineStep;
    expect(stepSummary(free)).toBe('no tag v1 yet');
    // VM-1846: run_ci and wait_ci in words.
    const git = (g: Record<string, unknown>) => ({ name: 's', target: { git: g } }) as PipelineStep;
    expect(stepSummary(git({ action: 'run_ci', workflow: 'nightly.yml', ref: 'develop' }))).toBe(
      'start nightly.yml on develop',
    );
    expect(stepSummary(git({ action: 'wait_ci', workflow: 'nightly.yml', ref: 'develop', run_id: '{{x}}' }))).toBe(
      'wait for nightly.yml run {{x}}',
    );
    expect(stepSummary(git({ action: 'wait_ci', workflow: 'images.yml', ref: 'main' }))).toBe(
      'wait for images.yml on main',
    );
    expect(defaultTarget('git')).toEqual({ git: { action: 'merge' } });
    const edited = {
      name: 'tag',
      target: { git: { action: 'tag', name: 'v1', ref: 'main', repo: '', message: '', from: undefined } },
    } as unknown as PipelineStep;
    expect(cleanStep(edited)).toEqual({ name: 'tag', target: { git: { action: 'tag', name: 'v1', ref: 'main' } } });
  });

  it('a publish step (VM-3119): its kind, one line, and what is sent', () => {
    const author = { name: 'Bot', email: 'bot@example.com' };
    const s = {
      name: 'out',
      target: { publish: { to: 'public', author, tag: 'v1' } },
      run: './export.sh',
    } as PipelineStep;
    expect(targetKind(s.target)).toBe('publish');
    expect(stepSummary(s)).toBe('./export.sh → public as v1');
    expect(
      stepSummary({ name: 'out', target: { publish: { to: 'public', branch: 'main', author, dir: 'docs' } } }),
    ).toBe('docs → public main');
    const edited = {
      name: 'out',
      target: { publish: { to: 'public', author, dir: 'docs', allow: ['', 'x'] } },
      run: '',
    };
    expect(cleanStep(edited as PipelineStep)).toEqual({
      name: 'out',
      target: { publish: { to: 'public', author, dir: 'docs', allow: ['x'] } },
    });
  });
});

describe('YAML errors in parts (VM-1252)', () => {
  it('splits the position and keeps the code frame with its line breaks', () => {
    const msg =
      'Flow sequence in block collection must be sufficiently indented and end with a ] at line 2, column 9:\n\nsteps: [\n        ^\n';
    expect(yamlErrorParts(msg)).toEqual({
      where: 'line 2, column 9',
      message: 'Flow sequence in block collection must be sufficiently indented and end with a ]',
      frame: 'steps: [\n        ^',
    });
    expect(yamlErrorParts('the document must be a mapping')).toEqual({
      where: null,
      message: 'the document must be a mapping',
      frame: null,
    });
  });
});

describe('a run whose pipeline was deleted (VM-2100)', () => {
  it('is removed when the name answers 404 or names a newer pipeline; undecided while loading', () => {
    const run = { pipeline_id: 'p1' };
    expect(pipelineRemoved(run, undefined, true)).toBe(true);
    expect(pipelineRemoved(run, { id: 'p2' }, false)).toBe(true);
    expect(pipelineRemoved(run, { id: 'p1' }, false)).toBe(false);
    expect(pipelineRemoved(run, undefined, false)).toBe(false);
  });
});

describe('entity values of a run and its steps (VM-2162)', () => {
  const run = (data: Record<string, unknown>) => ({
    trigger: { type: 'task', event_seq: 3, ref: null, sha: null, data },
  });

  it('a task-triggered run names its task; other triggers none', () => {
    expect(runTriggerTask(run({ event: 'task.updated', task: { id: 'T1', key: 'SHO-7' } }))).toBe('SHO-7');
    expect(runTriggerTask(run({ by: 'owner' }))).toBeNull();
    expect(runTriggerTask(run({ task: { key: '' } }))).toBeNull();
    expect(runTriggerTask(run({ task: 'SHO-7' }))).toBeNull();
  });

  it("a step's node or integration, by its picker's id and tab; an unknown name is plain text", () => {
    const nodes = [{ id: 'N1', name: 'pi5' }];
    const integrations = [
      { name: 'prod-portainer', kinds: ['deploy'] },
      { name: 'gitea', kinds: ['git'] },
    ];
    expect(targetEntity({ node: { node: 'pi5' } }, nodes, integrations)).toEqual({
      ref: { kind: 'node', id: 'N1' },
      label: 'pi5',
      exists: true,
    });
    expect(targetEntity({ node: { node: 'gone' } }, nodes, integrations)?.exists).toBe(false);
    expect(targetEntity({ node: {} }, nodes, integrations)).toBeNull();
    expect(
      targetEntity({ portainer: { integration: 'prod-portainer', stack: 's' } } as never, nodes, integrations),
    ).toEqual({ ref: { kind: 'integration', tab: 'deploy' }, label: 'prod-portainer', exists: true });
    expect(targetEntity({ git: { action: 'merge', integration: 'gitea' } } as never, nodes, integrations)).toEqual({
      ref: { kind: 'integration', tab: 'git' },
      label: 'gitea',
      exists: true,
    });
    // A role (repo_host) or a deleted integration: no page to open.
    expect(targetEntity({ git: { action: 'merge', integration: 'repo_host' } } as never, nodes, integrations)).toEqual({
      ref: { kind: 'integration', tab: 'git' },
      label: 'repo_host',
      exists: false,
    });
    expect(targetEntity({ http: { method: 'GET', url: 'https://x.example.com' } } as never, nodes, integrations)).toBe(
      null,
    );
    expect(targetEntity(undefined, nodes, integrations)).toBeNull();
  });
});

it('a kept draft comes back with its lines as typed, unreadable ones too (VM-2685)', () => {
  const draft: Draft = {
    ...draftOf(pipeline),
    vars: parseKv('A=1\n\nbroken line'),
    rules: { if: parseConditions('data.branch = main') as Draft['rules']['if'] },
  };
  const { draft: back } = parseDraftJson(draftJson({ draft })) as { draft: Draft };
  expect(back.vars).toEqual({ A: '1' });
  expect(linesText(back.vars, kvText)).toBe('A=1\n\nbroken line');
  expect(lineProblems(back)).toEqual(lineProblems(draft));
  expect(lineProblems(back)).toHaveLength(1);
  expect(saveBody(back)).toEqual(saveBody(draft));
  const clean = draftOf(pipeline);
  expect(sameDraft(parseDraftJson(draftJson(clean)) as Draft, clean)).toBe(true);
});

describe('what changed, and the folded sections in one line (VM-2783)', () => {
  it('counts the changed fields; an unreadable line is a change too', () => {
    const saved = blankDraft(false);
    expect(changedCount({ ...saved }, saved)).toBe(0);
    expect(changedCount({ ...saved, name: 'x', approval: true }, saved)).toBe(2);
    expect(changedCount({ ...saved, vars: parseKv('REGION eu-west-1') }, saved)).toBe(1);
  });

  it('rules and variables read as one line', () => {
    expect(rulesText({})).toBe('queue, at most 10 per hour');
    expect(rulesText({ concurrency: 'replace', max_per_hour: 3, if: { 'data.branch': 'main' } })).toBe(
      'replace, at most 3 per hour, 1 condition',
    );
    expect(varsText({ vars: {}, secrets: [] })).toBe('none');
    expect(varsText({ vars: { A: '1', B: '2' }, secrets: [{ env: 'K', secret: 'k' }] })).toBe('2 variables, 1 secret');
  });
});

describe('the pipeline changed elsewhere while it is edited (VM-2596)', () => {
  const was: Draft = { ...blankDraft(true), name: 'deploy', description: 'first' };
  const steps = [{ ...was.steps[0]!, run: 'echo two' }];

  it('a field without an edit takes the stored value, an edited one stays', () => {
    const r = rebaseDraft({ ...was, description: 'mine' }, was, { ...was, steps });
    expect(r.draft).toEqual({ ...was, description: 'mine', steps });
    expect(r.newer).toEqual({ taken: ['steps'], clash: [] });
  });

  it('a field changed on both sides keeps the edit and is named, until it is the stored value', () => {
    const is = { ...was, description: 'theirs', steps };
    const r = rebaseDraft({ ...was, description: 'mine' }, was, is);
    expect(r.draft.description).toBe('mine');
    expect(r.newer).toEqual({ taken: ['steps'], clash: ['description'] });
    expect(openClashes(r.newer, r.draft, is)).toEqual(['description']);
    expect(openClashes(r.newer, { ...r.draft, description: 'theirs' }, is)).toEqual([]);
    expect(rebaseDraft({ ...was, description: 'theirs' }, was, is).newer.clash).toEqual([]);
  });

  it('a line that cannot be read is an edit and stays', () => {
    const vars = parseKv('broken line');
    const r = rebaseDraft({ ...was, vars }, was, { ...was, vars: { A: '1' } });
    expect(r.draft.vars).toBe(vars);
    expect(r.newer.clash).toEqual(['vars']);
  });

  it('after a save, what was edited while it ran stays; the rest is what is stored (VM-2597)', () => {
    const sent = { ...was, name: ' deploy ', description: 'mine' };
    const stored = { ...was, description: 'mine' };
    expect(draftAfterSave(sent, sent, stored)).toBe(stored);
    expect(draftAfterSave({ ...sent, steps }, sent, stored)).toMatchObject({ description: 'mine', steps });
    // Typed on in the field that was sent, or changed back.
    expect(draftAfterSave({ ...sent, description: 'mine too' }, sent, stored).description).toBe('mine too');
    expect(draftAfterSave({ ...sent, description: 'first' }, sent, stored).description).toBe('first');
  });

  it('two changes elsewhere add up', () => {
    expect(mergeNewer({ taken: ['steps'], clash: [] }, { taken: ['vars'], clash: ['steps'] })).toEqual({
      taken: ['vars'],
      clash: ['steps'],
    });
  });
});

describe('git step actions (VM-3196)', () => {
  const step = (git: object) => ({ name: 's', target: { git } }) as PipelineStep;

  it('switching the action drops every field the new one does not take', () => {
    const t = { action: 'check_ci', repo: 'code', ref: 'main', check: 'Gate', search: 5, on_not_green: 'end_run' };
    const next = { ...t, ...gitActionPatch(t, 'run_ci') };
    expect(cleanStep(step(next))).toEqual(step({ action: 'run_ci', repo: 'code', ref: 'main' }));
    const back = { ...next, workflow: 'ci.yml', inputs: { a: '1' } };
    expect(cleanStep(step({ ...back, ...gitActionPatch(back, 'merge') }))).toEqual(
      step({ action: 'merge', repo: 'code' }),
    );
  });

  it('what the form writes is a step the master takes', () => {
    const files = 'package.json\n\nsub/package.json\n'.split('\n');
    const steps = [
      { action: 'run_ci', workflow: 'ci.yml', ref: 'main', inputs: parseKv('force=true\ndry-run=') },
      { action: 'wait_ci', workflow: 'ci.yml', ref: 'main', run_id: '{{steps.a.outputs.run_id}}', sha: '' },
      { action: 'set_version', ref: 'develop', version: '{{vars.V}}', bump: undefined, files, message: '' },
    ].map((git) => cleanStep(step(git)).target.git);
    for (const git of steps) expect(PipelineGitTarget.safeParse(git).error).toBeUndefined();
    expect(steps[2]!.files).toEqual(['package.json', 'sub/package.json']);
  });

  it('an input line that cannot be read holds the save', () => {
    const d = { ...draftOf(pipeline), steps: [step({ action: 'run_ci', inputs: parseKv('force') })] };
    expect(lineProblems(d)).toEqual(['Step s: Inputs, line 1: write KEY=value']);
  });
});
