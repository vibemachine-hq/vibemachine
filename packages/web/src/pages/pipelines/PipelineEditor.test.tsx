// Pipeline editor (task VM-1192): command steps are the default; the agent check is the exception, listed apart, and
// its form shows the instruction, inputs to pick, the token cap and the expected token cost.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { PIPELINE_GIT_ACTIONS, type PipelineStep } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectBuildsKey } from '../builds/buildQueries.js';
import { blankDraft, newStep, parseConditions, parseKv, type Draft } from './model.js';
import { PipelineEditor } from './PipelineEditor.js';

const P = '01JPROJ0000000000000000001';

function render(
  draft: Draft,
  typical: { tokens: number; runs: number } | null = null,
  invalid?: ReadonlySet<string>,
  pickers?: (c: QueryClient) => void,
): string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  pickers?.(client);
  client.setQueryData(['pipelines', 'typical-usage', P, 'test'], typical ? { mode: 'test', ...typical } : null);
  return renderToString(
    <QueryClientProvider client={client}>
      <StaticRouter location="/">
        <PipelineEditor draft={draft} onChange={() => undefined} projectId={P} invalid={invalid} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

/** Text without tags and entities, for phrases that span elements. */
const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ');

describe('pipeline editor triggers', () => {
  it("says that 'verified' is for tasks with owner review only (VM-2603)", () => {
    const at = (to: 'verified' | 'done') => text(render({ ...blankDraft(false), triggers: [{ type: 'task', to }] }));
    expect(at('verified')).toContain('Only tasks with Owner review stop at verified');
    expect(at('done')).not.toContain('Owner review');
  });
});

describe('pipeline editor steps (VM-1192)', () => {
  it('starts with a command step; the agent check is offered apart, after the script targets', () => {
    const d = blankDraft(false);
    expect(d.steps[0]!.target).toEqual({ node: {} });
    expect(newStep(d.steps, false).target).toEqual({ node: {} });
    const html = render(d);
    expect(html).toContain('aria-label="Command"');
    const commands = html.indexOf('<optgroup label="Commands and deploys">');
    const exception = html.indexOf('<optgroup label="Only when a script cannot check it">');
    expect(commands).toBeGreaterThan(-1);
    expect(exception).toBeGreaterThan(commands);
    expect(html.slice(exception)).toMatch(/^<optgroup[^>]*><option value="agent"/);
    expect(html.slice(commands, exception)).not.toContain('value="agent"');
    expect(html).not.toContain('An agent check starts a run');
  });

  it('shows the agent form: hint, test/research modes, input choices, cap and expected cost', () => {
    const agent: PipelineStep = {
      name: 'check',
      target: { agent: { mode: 'test', instruction: 'Open the page.', inputs: ['URL'], token_cap: 50_000 } },
    };
    const d: Draft = { ...blankDraft(false), vars: { URL: 'https://app.example.com', TAG: '1' }, steps: [agent] };
    const html = render(d, { tokens: 120_000, runs: 6 });
    const t = text(html);
    expect(t).toContain('An agent check starts a run of this project');
    expect(html).toContain('aria-label="Instruction"');
    expect(html).not.toContain('>chat<');
    expect(t).toContain('Starts a test run.');
    // Research is a task type of dev runs (VM-1905): a research step's run is a dev run with its rules.
    const research = text(
      render({ ...d, steps: [{ ...agent, target: { agent: { ...agent.target.agent!, mode: 'research' } } }] }),
    );
    expect(research).toContain('Starts a dev run that follows the research task rules');
    // Choices: the vars not taken yet (URL already is).
    expect(t).toContain('+ TAG');
    expect(t).not.toContain('+ URL');
    expect(t).toContain(
      "Expected cost: up to 50,000 tokens (the step's cap). A typical test run here uses about 120,000 tokens " +
        '(6 runs, last 30 days): the cap may stop it before it is done.',
    );
  });

  it('offers the earlier steps as input prefixes', () => {
    const agent: PipelineStep = {
      name: 'check',
      target: { agent: { mode: 'test', instruction: 'x', token_cap: 1000 } },
    };
    const build: PipelineStep = { name: 'build', target: { node: {} }, run: 'make' };
    // Two steps start closed; a one-step rollback list opens its step, which sees the main steps.
    const d: Draft = { ...blankDraft(false), steps: [build], rollback_steps: [agent] };
    expect(text(render(d))).toContain('+ build.');
  });
});

it('a git message with several lines is edited in a textarea, which keeps them (VM-2686)', () => {
  const message = 'Release 1\n\n- first';
  const git = { action: 'tag', name: 'v1', ref: 'main', message };
  const html = render({ ...blankDraft(false), steps: [{ name: 'tag', target: { git } } as PipelineStep] });
  expect(html).toMatch(/<textarea aria-label="Message \(annotated\)"[^>]*>Release 1\n\n- first<\/textarea>/);
});

describe('on failure choices match what Save accepts (VM-1251)', () => {
  /** The radios of each "On failure" group in render order: label → disabled. */
  const groups = (html: string) =>
    html
      .split('role="radiogroup" aria-label="On failure"')
      .slice(1)
      .map((g) => g.slice(0, g.indexOf('</div>')))
      .map((g) =>
        Object.fromEntries(
          [...g.matchAll(/<button([^>]*)>([^<]+)<\/button>/g)].map((m) => [m[2], / disabled=""/.test(m[1]!)]),
        ),
      );

  it('main steps: rollback is shown but disabled, with the reason, while the pipeline has no rollback steps', () => {
    const d = blankDraft(false);
    expect(d.rollback_steps).toEqual([]);
    const html = render(d);
    expect(groups(html)).toEqual([{ stop: false, continue: false, rollback: true }]);
    expect(html).toContain('title="rollback needs a rollback step below"');
    expect(text(html)).toContain('rollback needs a rollback step below');
  });

  it('with rollback steps: main steps may fail over to rollback; a rollback step offers stop | continue only', () => {
    const d = blankDraft(false);
    const draft: Draft = { ...d, rollback_steps: [{ ...newStep(d.steps, false), name: 'undo' }] };
    const html = render(draft);
    expect(groups(html)).toEqual([
      { stop: false, continue: false, rollback: false },
      { stop: false, continue: false },
    ]);
    expect(text(html)).not.toContain('rollback needs a rollback step below');
  });
});

describe('pipeline editor wording (VM-1252)', () => {
  it('a schedule trigger reads in words beside its cron; the approval help says your own Run counts as approval', () => {
    const d = blankDraft(false);
    const html = text(render({ ...d, approval: true, triggers: [{ type: 'schedule', cron: '0 9 * * 1' }] }));
    expect(html).toContain('every Monday at 09:00');
    expect(html).toContain('your own Run counts as approval');
    expect(html).not.toContain('Each run waits for your approval');
  });
});

describe('fields a failed save named (VM-1820)', () => {
  it('are marked invalid; the others are not', () => {
    const d = blankDraft(false);
    d.steps = [{ name: 'deploy', target: { ssh: { user: 'deploy' } } } as PipelineStep];
    const html = render(d, null, new Set(['name', 'steps.0.target.ssh.host']));
    expect(html).toMatch(/<input aria-label="Name" aria-invalid="true"/);
    expect(html).toMatch(/<input aria-label="Host" aria-invalid="true"/);
    expect(html).not.toMatch(/aria-label="User" aria-invalid/);
    expect(html).not.toMatch(/aria-label="Step name" aria-invalid/);
    expect(render(d)).not.toContain('aria-invalid');
  });
});

describe('ci trigger (VM-1845)', () => {
  it('offers the workflow, branch and conclusion; global pipelines do not offer it', () => {
    const d = blankDraft(false);
    d.triggers = [{ type: 'ci', workflow: 'nightly.yml', branch: 'develop', conclusion: 'success' }];
    const html = render(d);
    expect(html).toContain('<option value="ci" selected="">CI run finished</option>');
    expect(html).toMatch(/aria-label="Trigger 1 workflow"[^>]* value="nightly.yml"/);
    expect(html).toMatch(/aria-label="Trigger 1 branch"[^>]* value="develop"/);
    expect(html).toMatch(/aria-label="Trigger 1 conclusion"/);
    expect(html).toContain('<option value="success" selected="">success</option>');
    const global = blankDraft(true);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
    const g = renderToString(
      <QueryClientProvider client={client}>
        <StaticRouter location="/">
          <PipelineEditor draft={global} onChange={() => undefined} projectId={null} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(g).toContain('>Webhook</option>');
    expect(g).not.toContain('CI run finished');
  });
});

describe('webhook trigger (VM-2629)', () => {
  const html = (pipelineId: string | null, type: 'webhook' | 'manual' = 'webhook') => {
    const d = blankDraft(false);
    d.triggers = [type === 'webhook' ? { type, secret: 'HOOK_KEY' } : { type }];
    return renderToString(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })}>
        <StaticRouter location="/">
          <PipelineEditor draft={d} onChange={() => undefined} projectId={P} pipelineId={pipelineId} />
        </StaticRouter>
      </QueryClientProvider>,
    );
  };

  it('shows the address with Copy and how to sign; a new pipeline says when the address comes', () => {
    const stored = html('01JPIPE0000000000000000001');
    expect(stored).toMatch(/aria-label="Copy [^"]*\/api\/v1\/pipelines\/01JPIPE0000000000000000001\/hooks"/);
    expect(stored).toContain('X-VibeMachine-Signature: sha256=');
    const fresh = html(null);
    expect(fresh).toContain('once the pipeline is created');
    expect(fresh).not.toContain('/hooks');
    expect(html('01JPIPE0000000000000000001', 'manual')).not.toContain('X-VibeMachine-Signature');
  });
});

describe('entity links in the editor (VM-2162)', () => {
  it("links a step's node and the secrets page; a node the pickers do not list gets no link", () => {
    const d: Draft = {
      ...blankDraft(false),
      vars: { REGION: 'eu-west-1' }, // opens Variables and secrets
      steps: [{ name: 'build', target: { node: { node: 'pi5' } }, run: 'make' } as PipelineStep],
    };
    const html = render(d, null, undefined, (c) => {
      c.setQueryData(['pipelines', 'pickers', 'nodes'], [{ id: 'N1', name: 'pi5', status: 'ready' }]);
      c.setQueryData(['pipelines', 'pickers', 'secrets'], []);
    });
    expect(html).toContain('href="/nodes/N1"');
    expect(html).toContain('href="/settings/secrets"');
    expect(render(d)).not.toContain('href="/nodes/');
  });
});

describe('order and folds (VM-2783)', () => {
  const at = (html: string, title: string) => html.indexOf(`<section aria-label="${title}"`);

  it('the steps come right after the triggers; variables and rules are last', () => {
    const html = render(blankDraft(false));
    const order = ['General', 'Triggers', 'Steps', 'Rollback steps', 'Variables and secrets', 'Rules'].map((t) =>
      at(html, t),
    );
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('rules and empty variables are one line; set variables are open', () => {
    const d = blankDraft(false);
    const html = render({
      ...d,
      rules: { concurrency: 'skip', windows: [{ days: 'daily', from: '08:00', to: '20:00' }] },
    });
    expect(text(html)).toContain('Rules: skip, at most 10 per hour, 1 window');
    expect(text(html)).toContain('Variables and secrets: none');
    expect(html).not.toContain('aria-label="Conditions"');
    expect(html).not.toContain('aria-label="Variables"');
    expect(render({ ...d, vars: { A: '1' } })).toContain('aria-label="Variables"');
  });

  it('input builds: one line when empty, the recommended build of each, a warning without one (VM-3142)', () => {
    const d = blankDraft(false);
    expect(text(render(d))).toContain('Input builds: none');
    const html = render(
      {
        ...d,
        builds: [
          { name: 'my-app', package: 'com.example.app', channel: 'stable' },
          { name: 'web', package: 'web', channel: 'stable' },
        ],
      },
      null,
      new Set(['builds.1.name']),
      (c) => {
        c.setQueryData(projectBuildsKey(P), [
          {
            id: 'B1',
            package: 'com.example.app',
            channel: 'stable',
            number: 3,
            build_version: '1.4.2',
            file: { name: 'app.apk', size: 1, sha256: 'a'.repeat(64) },
            recommended: true,
          },
          { id: 'B2', package: 'web', channel: 'test', number: 1, build_version: null, recommended: true },
        ]);
      },
    );
    expect(text(html)).toMatch(/Recommended now: *1\.4\.2/);
    expect(html).toContain('$VIBEM_BUILD_MY_APP_FILE');
    expect(html).not.toContain('$VIBEM_BUILD_MY_APP_IMAGE');
    expect(html).toContain('$VIBEM_BUILD_WEB_IMAGE');
    expect(text(html).match(/No recommended build in this channel/g)).toHaveLength(1);
    expect(html).toMatch(/aria-label="Build 2 name" aria-invalid="true"/);
  });

  it('a field a failed save named opens its fold', () => {
    const html = render(blankDraft(false), null, new Set(['rules.max_per_hour']));
    expect(html).toContain('aria-label="At most per hour"');
    expect(text(html)).toContain('skip: a new trigger is ignored while one runs');
    expect(html).not.toContain('aria-label="Variables"');
  });
});

describe('pipeline editor lines (VM-2580)', () => {
  it('marks a condition or variable line it cannot read, and keeps its text', () => {
    const html = render({
      ...blankDraft(false),
      vars: parseKv('REGION eu-west-1'),
      rules: { if: parseConditions('data.branch: main') as never },
    });
    expect(html).toMatch(/<textarea aria-label="Conditions" aria-invalid="true"[^>]*>data\.branch: main</);
    expect(html).toMatch(/<textarea aria-label="Variables" aria-invalid="true"[^>]*>REGION eu-west-1</);
    expect(text(html)).toContain('Line 1: write path = value');
    expect(text(html)).toContain('Line 1: write KEY=value');
    expect(render(blankDraft(false))).not.toContain('aria-invalid="true"');
  });
});

describe('pipeline editor git steps (VM-3196)', () => {
  const git = (settings: object) =>
    render({ ...blankDraft(false), steps: [{ name: 's', target: { git: settings } } as PipelineStep] });
  /** The value of the input or textarea with this label; undefined = not shown. */
  const value = (html: string, label: string) => {
    const tag = new RegExp(`<(input|textarea)[^>]*aria-label="${label}"[^>]*>([^<]*)`).exec(html);
    return tag?.[1] === 'textarea' ? tag[2] : /value="([^"]*)"/.exec(tag?.[0] ?? '')?.[1];
  };

  it('offers every action the schema knows and selects the one of the step', () => {
    for (const action of PIPELINE_GIT_ACTIONS) {
      expect(git({ action })).toMatch(new RegExp(`<option value="${action}" selected="">${action} — `));
    }
  });

  it('run_ci: workflow, ref and inputs', () => {
    const html = git({
      action: 'run_ci',
      workflow: 'nightly.yml',
      ref: 'develop',
      inputs: { force: 'true', 'dry-run': '' },
    });
    expect(value(html, 'Workflow')).toBe('nightly.yml');
    expect(value(html, 'Ref')).toBe('develop');
    expect(value(html, 'Inputs')).toBe('force=true\ndry-run=');
    expect(value(html, 'Run ID')).toBeUndefined();
  });

  it('wait_ci: the run or the commit waited for', () => {
    const html = git({ action: 'wait_ci', workflow: 'images.yml', ref: 'main', run_id: '42', sha: 'abcdef1' });
    expect(value(html, 'Workflow')).toBe('images.yml');
    expect(value(html, 'Run ID')).toBe('42');
    expect(value(html, 'Commit')).toBe('abcdef1');
    expect(value(html, 'Inputs')).toBeUndefined();
  });

  it('set_version: branch, version, next patch, files and message', () => {
    const files = ['package.json', 'packages/a/package.json'];
    const html = git({ action: 'set_version', ref: 'develop', version: '1.2.0', bump: 'patch', files, message: 'm' });
    expect(value(html, 'Branch')).toBe('develop');
    expect(value(html, 'Version')).toBe('1.2.0');
    expect(value(html, 'Files')).toBe(files.join('\n'));
    expect(value(html, 'Commit message')).toBe('m');
    expect(html).toMatch(/aria-(checked|pressed|selected)="true"[^>]*>next patch/);
  });
});
