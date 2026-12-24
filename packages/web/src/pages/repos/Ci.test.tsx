// The CI card (VM-2838) on the fake integration's data: no CI, empty, runs, jobs, log, refused and failed.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { CiJobInfo, CiJobLog, CiRunInfo, Project, Repo } from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { fakeCi, FakeIntegrationAdapter } from '@vibem/shared/testing';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { UiModeProvider } from '../../ui/simple.js';
import {
  CI_PAGE,
  CiBranchLink,
  CiCardView,
  ciDuration,
  CiJobsView,
  CiLogView,
  ciRunsKey,
  CiSection,
  ciUnavailable,
  mergeRuns,
  parseInputs,
  RunWorkflowForm,
  workflowFiles,
} from './Ci.js';
import { hostOpsKey } from './repoHost.js';

const adapter = new FakeIntegrationAdapter().withCi(fakeCi());
const call = async <T,>(op: string, args: Record<string, string | number | boolean>) =>
  (await adapter.ops.find((o) => o.name === op)!.run({ auth: { secret: null } } as never, args, { repo: 'shop' })) as T;
const runs = await call<CiRunInfo[]>('ci.runs', { limit: CI_PAGE });
const { jobs } = await call<{ jobs: CiJobInfo[] }>('ci.jobs', { id: '901' });
const log = (await call<{ jobs: CiJobLog[] }>('ci.logs', { id: '901', job: '12' })).jobs[0]!;

const project = { id: 'p', slug: 'shop', name: 'Shop' } as unknown as Project;
const repos = [
  { id: 'r1', name: 'shop', role: 'code', default_branch: 'main' },
  { id: 'r2', name: 'theme', role: 'reference', default_branch: 'main' },
] as unknown as Repo[];

const nothing = () => undefined;
const page = (node: ReactNode, setup?: (qc: QueryClient) => void, at = '/') => {
  const qc = new QueryClient();
  setup?.(qc);
  return renderToString(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
};
const card = (over: Partial<Parameters<typeof CiCardView>[0]> = {}) =>
  page(
    <CiCardView
      repo="shop"
      branch=""
      onBranch={nothing}
      runs={runs}
      error={null}
      onRetry={nothing}
      busy={false}
      more="no"
      onMore={nothing}
      start="yes"
      onStart={nothing}
      started={null}
      renderJobs={(r) => <CiJobsView {...jobsProps} jobs={r.id === '901' ? jobs : []} />}
      {...over}
    />,
  );
const jobsProps = { error: null, onRetry: nothing, busy: false, shown: null, onShow: nothing, renderLog: () => null };
const button = (html: string, text: string) =>
  html.match(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)?.find((b) => b.includes(text));

describe('the CI card (VM-2838)', () => {
  it('one card per own repo when the provider lists CI runs, else one line that says why', () => {
    const section = (ops: { name: string; allowed: boolean }[]) =>
      page(<CiSection project={project} repos={repos} />, (qc) => {
        qc.setQueryData(hostOpsKey('p'), ops);
        qc.setQueryData(ciRunsKey('p', 'shop', ''), { pages: [runs], pageParams: [1] });
      });
    const html = section(adapter.ops.map((o) => ({ name: o.name, allowed: true })));
    expect(html).toContain('CI · shop');
    expect(html).not.toContain('CI · theme');
    expect(html).toContain('Show older runs');
    for (const ops of [[], [{ name: 'pr.list', allowed: true }], [{ name: 'ci.runs', allowed: false }]]) {
      const line = section(ops);
      expect(line).toContain('data-testid="ci-unavailable"');
      expect(line).not.toContain('CI · shop');
    }
    expect(ciUnavailable([{ name: 'ci.runs', allowed: false }])).toContain('integrations.ops_read');
  });

  it('empty: says so, and names the branch', () => {
    expect(card({ runs: [] })).toContain('No CI run in this repo yet.');
    expect(card({ runs: [], branch: 'topic' })).toContain('No CI run on topic.');
  });

  it('lists workflow, branch, commit, result, duration and the provider link; text from outside stays text', () => {
    const html = card();
    expect(html).toContain('Nightly');
    expect(html).toContain('in progress');
    expect(html).toContain('vibem/run-cart');
    expect(html).toContain('>901aaaa<');
    expect(html).toContain('10 min 0 s');
    expect(html).toContain('href="https://hub.example.com/acme/shop/actions/runs/901"');
    expect(html).toContain('Cart: &lt;i&gt;tax&lt;/i&gt;');
    const bad = card({ runs: [{ ...runs[1]!, url: 'javascript:alert(1)', branch: '\u001b[31mred\u202e' }] });
    expect(bad).not.toContain('javascript:');
    expect(bad).toContain('>red<');
  });

  it('an open run shows its jobs and where the failed one stopped', () => {
    const html = card({ opened: '901' });
    expect(html).toContain('failed at: Run unit tests');
    expect(html).toContain('Show the log of test');
    expect(page(<CiJobsView {...jobsProps} jobs={[]} />)).toContain('lists no jobs');
    expect(page(<CiJobsView {...jobsProps} jobs={null} error={new Error('down')} />)).toContain('role="alert"');
  });

  it('the log marks its first error, without HTML and terminal codes', () => {
    const html = page(<CiLogView log={log} name="test" file="x.log" />);
    expect(html).toContain('121 lines, first error at line 80');
    const line = html.match(/<li data-first-error="true"[^>]*>.*?<\/li>/)![0];
    expect(line).toContain('FAIL src/cart.test.ts &gt; &lt;b&gt;total&lt;/b&gt; adds the tax');
    expect(html).not.toContain('\u001b');
    expect(html).toContain('Download the log of test');
    const part = page(<CiLogView log={{ ...log, lines: 5000, from: 1001, error_line: 1080 }} name="t" file="x" />);
    expect(part).toContain('Lines 1001–1121 of 5000');
    expect(part).toContain('Download shown lines');
    expect(page(<CiLogView log={{ ...log, log: 'none', tail: '' }} name="t" file="x" />)).toContain('has no log');
  });

  it('refused: Run workflow… is disabled with the reason; not offered: no button', () => {
    expect(button(card(), 'Run workflow…')).not.toContain('disabled=""');
    const html = card({ start: 'refused' });
    expect(button(html, 'Run workflow…')).toContain('disabled=""');
    expect(html).toContain('integrations.ops_write');
    expect(card({ start: 'no' })).not.toContain('Run workflow…');
  });

  it('failed: the reason with Retry; a repo hosted elsewhere is one line', () => {
    const failed = card({ runs: null, error: new ApiError(502, 'unavailable', 'needs Actions: Read') });
    expect(failed).toContain('Needs Actions: Read');
    expect(failed).toContain('role="alert"');
    const away = card({
      runs: null,
      error: new ApiError(400, 'bad_request', 'repo shop is not hosted on integration hub', {
        reason: 'not_project_resource',
      }),
    });
    expect(away).toContain('CI of shop: Repo shop is not hosted on integration hub');
    expect(away).not.toContain('role="alert"');
  });

  it('Run workflow…: suggests the known files, names a bad input line and the refusal', () => {
    expect(workflowFiles(runs)).toEqual(['ci.yml', 'nightly.yml']);
    expect(parseInputs('force=true\n\n note = a=b ')).toEqual({
      inputs: { force: 'true', note: 'a=b' },
      problem: null,
    });
    const html = page(
      <RunWorkflowForm
        form={{ workflow: 'ci.yml', ref: 'main', inputs: 'force' }}
        workflows={['ci.yml']}
        busy={false}
        error="GitHub refused to start ci.yml"
        onChange={nothing}
      />,
    );
    expect(html).toContain('<option value="ci.yml"');
    expect(html).toContain('Write each input as name=value');
    expect(html).toMatch(/role="alert"[^>]*>GitHub refused/);
    expect(
      card({ started: { workflow: 'ci.yml', ref: 'main', run: null, runs_url: 'https://h.example/a' } }),
    ).toContain('Started ci.yml on main.');
  });

  it('a second page repeats no run; durations read well', async () => {
    const second = await call<CiRunInfo[]>('ci.runs', { limit: CI_PAGE, page: 2 });
    expect(second).toHaveLength(12);
    expect(mergeRuns([runs, [runs.at(-1)!, ...second]])).toHaveLength(32);
    expect([42, 125, 7260, null].map(ciDuration)).toEqual(['42 s', '2 min 5 s', '2 h 1 min', '']);
  });

  it('task and run pages link to the runs of their branch, in expert mode and where there is CI', () => {
    const link = (allowed: boolean, mode: 'simple' | 'expert') =>
      page(
        <UiModeProvider mode={mode}>
          <CiBranchLink project={project} repo="shop" branch="vibem/run-1" />
        </UiModeProvider>,
        (qc) => qc.setQueryData(hostOpsKey('p'), [{ name: 'ci.runs', allowed }]),
      );
    expect(link(true, 'expert')).toContain(
      'href="/projects/shop/settings?section=repos&amp;ci_repo=shop&amp;ci=vibem%2Frun-1"',
    );
    expect(link(false, 'expert')).toBe('');
    expect(link(true, 'simple')).toBe('');
  });
});
