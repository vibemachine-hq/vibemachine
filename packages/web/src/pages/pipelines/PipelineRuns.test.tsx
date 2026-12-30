// Pipeline run page (VM-1252): an http step shows its status, not a made-up exit code; the owner's own start of an
// approval pipeline says it counted as the approval.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Pipeline, PipelineRun, PipelineRunDetail, Project } from '@vibem/shared';
import type { ReactElement } from 'react';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { PROJECTS_KEY } from '../../ui/projects.js';
import { draftOf, NEW_SEGMENT } from './model.js';
import { PipelineRunView, PipelineRunsList, StepCode, ownStartApproved, runKey, runsKey } from './PipelineRuns.js';
import { PipelinesPage } from './PipelinesPage.js';

describe('pipeline run page (VM-1252)', () => {
  it('http steps show HTTP <status> (or nothing when it failed: the error names it); commands show exit N', () => {
    expect(renderToString(<StepCode step={{ target: 'http', exit_code: 0, outputs: { status: '200' } }} />)).toContain(
      'HTTP <!-- -->200',
    );
    expect(renderToString(<StepCode step={{ target: 'http', exit_code: 1, outputs: {} }} />)).toBe('');
    expect(renderToString(<StepCode step={{ target: 'node', exit_code: 2, outputs: {} }} />)).toContain(
      'exit <!-- -->2',
    );
    expect(renderToString(<StepCode step={{ target: 'node', exit_code: null, outputs: {} }} />)).toBe('');
  });

  it("the owner's own manual start of an approval pipeline is its approval", () => {
    const run = (type: string, by: string): Pick<PipelineRun, 'trigger' | 'created_by'> => ({
      trigger: { type, event_seq: null, ref: null, sha: null, data: {} },
      created_by: by,
    });
    expect(ownStartApproved(run('manual', 'owner'), { approval: true })).toBe(true);
    expect(ownStartApproved(run('manual', 'owner'), { approval: false })).toBe(false);
    expect(ownStartApproved(run('manual', 'controller:shop'), { approval: true })).toBe(false);
    expect(ownStartApproved(run('merge', 'owner'), { approval: true })).toBe(false);
    expect(ownStartApproved(run('manual', 'owner'), undefined)).toBe(false);
  });
});

describe('pipeline runs link their entities (VM-2162)', () => {
  const P = '01JPROJ0000000000000000001';
  const project = { id: P, slug: 'shop', name: 'Shop', status: 'active' } as unknown as Project;
  const pipeline = {
    id: '01JPIPE0000000000000000001',
    name: 'deploy',
    project_id: P,
    version: 2,
    approval: false,
    steps: [
      { name: 'build', target: { node: { node: 'pi5' } }, run: 'make' },
      { name: 'ship', target: { portainer: { integration: 'prod', stack: 'web' } } },
      { name: 'ping', target: { http: { method: 'GET', url: 'https://x.example.com' } } },
    ],
    rollback_steps: [],
  } as unknown as Pipeline;
  const step = (name: string, target: string) => ({
    name,
    phase: 'main',
    target,
    status: 'succeeded',
    attempts: 1,
    exit_code: 0,
    started_at: null,
    ended_at: null,
    duration_ms: 10,
    outputs: {},
    error: null,
  });
  const run = {
    id: '01JRUN00000000000000000002',
    pipeline_id: pipeline.id,
    pipeline_name: 'deploy',
    pipeline_version: 2,
    project_id: P,
    trigger: { type: 'task', event_seq: 9, ref: null, sha: null, data: { task: { id: 'T', key: 'SHO-7' } } },
    vars: {},
    status: 'succeeded',
    steps: [step('build', 'node'), step('ship', 'portainer'), step('ping', 'http')],
    rerun_of: '01JRUN000000000000000000AB',
    from_step: 'ship',
    job_id: '01JJOB000000000000000000CD',
    error: null,
    created_by: 'owner',
    created_at: new Date().toISOString(),
    started_at: null,
    ended_at: null,
    logs: {},
  } as unknown as PipelineRunDetail;
  const render = (el: ReactElement, base: string, pick = true, next: string | null = null) => {
    const c = new QueryClient();
    c.setQueryData(PROJECTS_KEY, [project]);
    c.setQueryData(runsKey(pipeline.id), {
      pages: [{ items: [run as PipelineRun], next_cursor: next }],
      pageParams: [undefined],
    });
    c.setQueryData(runKey(run.id), run);
    c.setQueryData(['pipelines', 'one', P, 'deploy'], pipeline);
    c.setQueryData(['pipelines', 'pickers', 'nodes'], pick ? [{ id: 'N1', name: 'pi5' }] : []);
    c.setQueryData(['pipelines', 'pickers', 'integrations'], [{ id: 'I1', name: 'prod', kinds: ['deploy'] }]);
    c.setQueryData(['pipelines', 'pickers', 'secrets'], []);
    return renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={base}>{el}</StaticRouter>
      </QueryClientProvider>,
    );
  };
  const base = '/projects/shop/automation/pipelines';

  it('the runs list: a row whose run id opens the run and whose task keeps its own link', () => {
    const out = render(<PipelineRunsList pipeline={pipeline} base={base} />, `${base}/deploy/runs`);
    expect(out).toContain('data-row=""');
    expect(out).toMatch(
      /<a [^>]*data-row-link=""[^>]*href="\/projects\/shop\/automation\/pipelines\/deploy\/runs\/01JRUN00000000000000000002"/,
    );
    expect(out).toContain('href="/projects/shop/board?task=SHO-7"');
  });

  it('the runs list offers older runs only while there are more (VM-2537)', () => {
    const list = <PipelineRunsList pipeline={pipeline} base={base} />;
    expect(render(list, `${base}/deploy/runs`)).not.toContain('Load older');
    const more = render(list, `${base}/deploy/runs`, true, 'c1');
    expect(more).toContain('Showing the newest 1 runs');
    expect(more).toContain('Load older');
  });

  it("the run page: task, job, rerun-of run and the steps' node and integration", () => {
    const out = render(<PipelineRunView base={base} name="deploy" runId={run.id} />, `${base}/deploy/runs/${run.id}`);
    expect(out).toContain('href="/projects/shop/board?task=SHO-7"');
    expect(out).toContain('href="/activity/jobs?job=01JJOB000000000000000000CD"');
    expect(out).toContain(`href="${base}/deploy/runs/01JRUN000000000000000000AB"`);
    expect(out).toContain('href="/nodes/N1"');
    expect(out).toContain('href="/integrations/deploy"');
    // Inside its project the project row is not repeated.
    expect(out).not.toContain('>Project</dt>');
  });

  it('the run page names its input builds and a channel without one (VM-3142)', () => {
    const c = new QueryClient();
    c.setQueryData(PROJECTS_KEY, [project]);
    const builds = [
      {
        name: 'app',
        package: 'com.example.app',
        channel: 'stable',
        build: { id: 'B1', number: 3, build_version: '1.4.2' },
      },
      { name: 'web', package: 'web', channel: 'test', build: null },
    ];
    c.setQueryData(runKey(run.id), { ...run, builds });
    const html = renderToString(
      <QueryClientProvider client={c}>
        <StaticRouter location={base}>
          <PipelineRunView base={base} name="deploy" runId={run.id} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toMatch(/href="\/projects\/shop\/builds\?build=B1"[^>]*>1\.4\.2</);
    expect(html).toContain('no recommended build');
  });

  it('a run that waits for approval says so and links its card (VM-2727)', () => {
    const page = (extra: object) => {
      const c = new QueryClient();
      c.setQueryData(PROJECTS_KEY, [project]);
      c.setQueryData(runKey(run.id), { ...run, status: 'waiting_approval', ...extra });
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location={`${base}/deploy/runs/${run.id}`}>
            <PipelineRunView base={base} name="deploy" runId={run.id} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const waiting = page({ approval_item_id: '01JCARD000000000000000001' });
    expect(waiting).toContain('waits for your approval');
    expect(waiting).toContain('href="/inbox?item=01JCARD000000000000000001"');
    expect(page({ approval_item_id: null })).toContain('see the inbox');
    expect(page({ status: 'queued' })).not.toContain('waits for your approval');
  });

  it('a disabled pipeline starts no run: Run and Rerun are off and say why (VM-2583)', () => {
    const page = (enabled: boolean, sub: string) => {
      const c = new QueryClient();
      const p = {
        ...draftOf(pipeline),
        ...pipeline,
        enabled,
        triggers: [],
        rules: {},
        vars: {},
        secrets: [],
        builds: [],
      };
      c.setQueryData(PROJECTS_KEY, [project]);
      c.setQueryData(['pipelines', 'one', P, 'deploy'], p);
      c.setQueryData(runKey(run.id), { ...run, status: 'failed', steps: [{ ...run.steps[0], status: 'failed' }] });
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location={`${base}/${sub}`}>
            <PipelinesPage project={project} sub={sub} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const off = (html: string) => html.split('title="The pipeline is disabled"').length - 1;
    expect(off(page(false, 'deploy'))).toBe(1);
    expect(page(false, 'deploy')).toContain('no trigger, no Run, no Rerun');
    // Rerun in the header and on the failed step.
    expect(off(page(false, `deploy/runs/${run.id}`))).toBe(2);
    expect(page(false, `deploy/runs/${run.id}`)).toContain('disabled: enable it to rerun');
    expect(off(page(true, 'deploy'))).toBe(0);
    expect(off(page(true, `deploy/runs/${run.id}`))).toBe(0);
  });

  it('in the trash a pipeline and its run are only looked at (VM-3048)', () => {
    const page = (status: Project['status'], sub: string) => {
      const c = new QueryClient();
      const p = {
        ...draftOf(pipeline),
        ...pipeline,
        enabled: true,
        triggers: [{ type: 'manual' }],
        rules: {},
        vars: {},
        secrets: [{ env: 'KEY', secret: 'DEPLOY' }],
        builds: [],
      };
      const own = { ...project, status };
      c.setQueryData(PROJECTS_KEY, [own]);
      c.setQueryData(['pipelines', 'one', P, 'deploy'], p);
      c.setQueryData(runsKey(pipeline.id), { pages: [{ items: [], next_cursor: null }], pageParams: [undefined] });
      c.setQueryData(runKey(run.id), { ...run, status: 'failed', steps: [{ ...run.steps[0], status: 'failed' }] });
      c.setQueryData(runKey('live'), { ...run, id: 'live', status: 'running' });
      return renderToString(
        <QueryClientProvider client={c}>
          <StaticRouter location={`${base}/${sub}`}>
            <PipelinesPage project={own} sub={sub} />
          </StaticRouter>
        </QueryClientProvider>,
      );
    };
    const changes = /> (?:Test|Run)<|Delete deploy|aria-label="(?:Add|Remove|Move) |Drag to reorder|<\/svg> Rerun/;
    for (const sub of ['deploy', 'deploy/runs', `deploy/runs/${run.id}`]) {
      expect(page('active', sub), sub).toMatch(changes);
      expect(page('deleted', sub), sub).not.toMatch(changes);
    }
    // Work that still runs can be stopped there too (VM-3053); an ended run has nothing to cancel.
    expect(page('deleted', 'deploy/runs/live')).toMatch(/<\/svg> Cancel/);
    expect(page('deleted', 'deploy/runs/live')).not.toMatch(changes);
    expect(page('deleted', `deploy/runs/${run.id}`)).not.toMatch(/<\/svg> Cancel/);
    const editor = page('deleted', 'deploy');
    // The fields are off; the buttons that open a step stay outside of them.
    expect(editor).toContain('<fieldset disabled=""');
    const outside = editor.replace(/<fieldset.*?<\/fieldset>/gs, '');
    expect(outside).not.toMatch(/<(?:input|select|textarea)/);
    expect(outside.match(/aria-expanded="false"/g)!.length).toBeGreaterThanOrEqual(3);
    expect(page('deleted', 'deploy/runs')).toContain('Nothing starts it while the project is in the trash.');
    expect(page('deleted', NEW_SEGMENT)).toContain('restore it to add one');
    expect(page('deleted', NEW_SEGMENT)).not.toContain('<input');
  });

  it('a node the pickers do not know is plain text, not a broken link', () => {
    const out = render(
      <PipelineRunView base={base} name="deploy" runId={run.id} />,
      `${base}/deploy/runs/${run.id}`,
      false,
    );
    expect(out).not.toContain('href="/nodes/');
    expect(out).toContain('data-entity-missing="node"');
  });
});
