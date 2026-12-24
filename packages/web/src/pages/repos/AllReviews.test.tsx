// "All" pull requests and issues (VM-2839) and the branch rules, on the fake integration's data.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitLink, Project, ProviderComment, ProviderIssue, PullRequestInfo, Repo, Task } from '@vibem/shared';
import { ApiError } from '@vibem/shared/light';
import { FakeIntegrationAdapter, fakeReviews } from '@vibem/shared/testing';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { UiModeProvider } from '../../ui/simple.js';
import {
  AllReviewsView,
  EntryView,
  issueEntry,
  MakeTaskForm,
  mergeEntries,
  prEntry,
  REVIEW_PAGE,
  reviewListKey,
  taskOf,
  tasksOf,
  taskTitle,
} from './AllReviews.js';
import { blockingNote, blockingRules, ruleText } from './blockingRules.js';
import { BlockingRuleNote, branchRulesKey, BranchRulesView } from './BranchRules.js';
import { hostOpsKey } from './repoHost.js';
import { gitLinksKey, ReviewsCard } from './Reviews.js';

const data = fakeReviews();
const adapter = new FakeIntegrationAdapter().withReviews(data);
const call = async <T,>(op: string, args: Record<string, string | number | boolean>) =>
  (await adapter.ops.find((o) => o.name === op)!.run({ auth: { secret: null } } as never, args, { repo: 'shop' })) as T;
const listed = await call<PullRequestInfo[]>('pr.list', { state: 'open', limit: REVIEW_PAGE });
const pulls = listed.map(prEntry);
const pull = prEntry((await call<PullRequestInfo>('pr.get', { number: 72 }))!);
const issues = (await call<ProviderIssue[]>('issue.list', { state: 'open', limit: REVIEW_PAGE })).map(issueEntry);
const said = await call<ProviderComment[]>('pr.comments', { number: 72 });

const project = { id: 'p', slug: 'shop', name: 'Shop' } as unknown as Project;
const repo = {
  id: 'r1',
  name: 'shop',
  role: 'code',
  remote: 'https://hub.example.com/acme/shop.git',
  merge_to: 'main',
  integration: 'direct',
  readonly: false,
  issue_sync: false,
} as unknown as Repo;

const nothing = () => undefined;
const page = (node: ReactNode, setup?: (qc: QueryClient) => void) => {
  const qc = new QueryClient();
  setup?.(qc);
  return renderToString(
    <QueryClientProvider client={qc}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
};
const button = (html: string, text: string) =>
  html.match(/<button[^>]*>(?:(?!<\/button>).)*<\/button>/g)?.find((b) => b.includes(text));

const list = (over: Partial<Parameters<typeof AllReviewsView>[0]> = {}) =>
  page(
    <AllReviewsView
      repo="shop"
      repos={['shop']}
      onRepo={nothing}
      kind="pr"
      kinds={['pr', 'issue']}
      onKind={nothing}
      state="open"
      onState={nothing}
      entries={pulls}
      error={null}
      onRetry={nothing}
      busy={false}
      more="no"
      onMore={nothing}
      renderEntry={() => 'DETAIL'}
      {...over}
    />,
  );
const ready = <T,>(value: T) => ({ data: value, error: null, busy: false, retry: nothing });
const detail = (over: Partial<Parameters<typeof EntryView>[0]> = {}) =>
  page(
    <EntryView
      entry={pull}
      text={{ loading: false }}
      comments={ready(said)}
      checks={ready({ sha: pull.sha!, checks: data.checks[pull.sha!]! })}
      comment="yes"
      sending={false}
      sendError={null}
      onSend={() => Promise.resolve()}
      project={project}
      tasks={[]}
      onMakeTask={nothing}
      {...over}
    />,
  );

describe('the reviews card switches to All (VM-2839)', () => {
  const card = (ops: { name: string; allowed: boolean }[], mode: 'simple' | 'expert' = 'expert') =>
    page(
      <UiModeProvider mode={mode}>
        <ReviewsCard project={project} repos={[repo]} initialView="all" />
      </UiModeProvider>,
      (qc) => {
        qc.setQueryData(hostOpsKey('p'), ops);
        qc.setQueryData(gitLinksKey('p'), []);
        qc.setQueryData(reviewListKey('p', 'shop', 'pr', 'open'), { pages: [pulls], pageParams: [1] });
      },
    );
  const all = (allowed: boolean) => adapter.ops.map((o) => ({ name: o.name, allowed }));

  it('shows for a repo without pull request integration once the provider lists them, in expert mode', () => {
    expect(card(all(true))).toContain('All pull requests of shop');
    expect(card(all(true))).toContain('Faster search');
    expect(card(all(true), 'simple')).toBe('');
    expect(card([])).toBe('');
  });

  it('refused: All is disabled and says which right is missing', () => {
    const html = card(all(false));
    expect(button(html, '>All<') ?? button(html, 'All')).toContain('disabled=""');
    expect(html).toContain('integrations.ops_read');
    expect(html).not.toContain('Faster search');
  });
});

describe('the list', () => {
  it('filled: number, title, author, branches, state and provider link, as text; paging and the state filter', () => {
    const html = list({ more: 'yes' });
    expect(html).toContain('Cart: &lt;b&gt;round&lt;/b&gt; the tax per line');
    expect(html).toContain('by dana');
    expect(html).toContain('topic-72 → main');
    expect(html).toContain('href="https://hub.example.com/acme/shop/pull/72"');
    expect(html).toContain('Merged and closed');
    expect(html).toContain('Show older pull requests');
    expect(list({ opened: 72 })).toContain('DETAIL');
    const hostile = list({ entries: [{ ...pulls[0]!, url: 'javascript:alert(1)', title: '\u001b[31mred\u202e' }] });
    expect(hostile).not.toContain('javascript:');
    expect(hostile).toContain('>red<');
  });

  it('a second page repeats no entry', async () => {
    const second = await call<ProviderIssue[]>('issue.list', { state: 'open', limit: REVIEW_PAGE, page: 2 });
    expect(issues).toHaveLength(REVIEW_PAGE);
    expect(mergeEntries([issues, [issues.at(-1)!, ...second.map(issueEntry)]])).toHaveLength(30);
  });

  it('empty, failed and hosted elsewhere', () => {
    expect(list({ entries: [], kind: 'issue', state: 'closed' })).toContain('No closed issue in shop.');
    const failed = list({ entries: null, error: new ApiError(502, 'unavailable', 'rate limit reached') });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Rate limit reached');
    const details = { reason: 'not_project_resource' };
    const away = list({ entries: null, error: new ApiError(400, 'bad_request', 'repo shop is elsewhere', details) });
    expect(away).toContain('Repo shop is elsewhere');
    expect(away).not.toContain('role="alert"');
  });
});

describe('an opened entry', () => {
  it('shows text, checks and comments without HTML and terminal codes', () => {
    const html = detail();
    expect(html).toContain('See &lt;script&gt;alert(1)&lt;/script&gt; #60.');
    expect(html).not.toContain('\u001b');
    expect(html).toContain('1 failed');
    expect(html).toContain('Does it cover &lt;i&gt;refunds&lt;/i&gt;?');
    expect(html).toContain('request changes');
    expect(html).toContain('src/cart.ts');
  });

  it('empty parts say so; a failed part does not hide the others', () => {
    const empty = detail({
      entry: { ...pull, body: '' },
      comments: ready([]),
      checks: ready(null),
    });
    expect(empty).toContain('No description.');
    expect(empty).toContain('No comments yet.');
    expect(empty).toContain('No checks for its last commit.');
    const failed = detail({ comments: { data: undefined, error: new Error('down'), busy: false, retry: nothing } });
    expect(failed).toContain('Could not load the comments');
    expect(failed).toContain('Rounds per line.');
  });

  it('refused: the comment box is disabled with the reason; not offered: no box; a failed comment says why', () => {
    const refused = detail({ comment: 'refused' });
    expect(refused).toMatch(/<textarea[^>]*disabled=""/);
    expect(refused).toContain('integrations.ops_write');
    expect(detail({ comment: 'no' })).not.toContain('<textarea');
    expect(detail({ sendError: 'The host said no' })).toContain('The host said no');
  });

  it('links to its task instead of offering a second one', () => {
    expect(detail()).toContain('Make a task of it…');
    const html = detail({ tasks: [{ id: 't1', key: 'SH-4', status: 'in_progress' } as Task] });
    expect(html).toContain('href="/projects/shop/board?task=SH-4"');
    expect(html).not.toContain('Make a task of it…');
  });
});

describe('a task made of an entry', () => {
  it('links to the original, is marked as text from outside and waits in the backlog', () => {
    const e = { ...issues[0]!, title: `Tax\u202e is\noff ${'x'.repeat(300)}` };
    expect(taskTitle(e).startsWith('Tax is off x')).toBe(true);
    expect(taskTitle(e).length).toBeLessThanOrEqual(200);
    expect(taskOf(e, 'shop', 'Fix the tax', 'Total is \u001b[1mwrong\u001b[0m')).toEqual({
      title: 'Fix the tax',
      description: 'Total is wrong\n\nFrom issue #60 in `shop` by sam: https://hub.example.com/acme/shop/issues/60',
      status: 'backlog',
      untrusted: true,
      external_url: 'https://hub.example.com/acme/shop/issues/60',
    });
    expect(taskOf({ ...e, url: 'javascript:x' }, 'shop', 'T', '')).not.toHaveProperty('external_url');
  });

  it('finds the tasks an entry has: by the sync link of this repo and kind, or by its address', () => {
    const tasks = [
      { id: 't1', external_url: null },
      { id: 't2', external_url: issues[0]!.url },
      { id: 't3', external_url: null },
    ] as Task[];
    const links = [
      { repo_id: 'r1', kind: 'issue', number: 60, task_ids: ['t1'] },
      { repo_id: 'r1', kind: 'pull_request', number: 60, task_ids: ['t3'] },
      { repo_id: 'r2', kind: 'issue', number: 60, task_ids: ['t3'] },
    ] as unknown as GitLink[];
    expect(tasksOf(issues[0]!, 'r1', tasks, links).map((t) => t.id)).toEqual(['t1', 't2']);
  });

  it('the form names look-alikes, issue sync and the refusal', () => {
    const html = page(
      <MakeTaskForm
        title="T"
        onTitle={nothing}
        body="B"
        onBody={nothing}
        busy={false}
        synced
        twins={['SH-4 Tax']}
        error="Not allowed"
      />,
    );
    for (const text of ['Issue sync is on', 'SH-4 Tax', 'Not allowed', 'marked as text from outside'])
      expect(html).toContain(text);
  });
});

describe('branch rules at the provider', () => {
  const sets = data.rulesets;
  const view = (over: Partial<Parameters<typeof BranchRulesView>[0]> = {}) =>
    page(<BranchRulesView repo={repo} offer="yes" sets={sets} error={null} onRetry={nothing} busy={false} {...over} />);

  it('names the rule that refuses the merges of runs, in the dialog and on the opened repo', () => {
    const note = blockingNote('main', blockingRules(repo, sets))!;
    expect(note).toContain('refuses merges of runs into main: “Reviewed main” (changes only through a pull request, 2');
    expect(view()).toContain(note);
    const row = page(<BlockingRuleNote project={project} repo={repo} />, (qc) => {
      qc.setQueryData(hostOpsKey('p'), [{ name: 'repo.rulesets', allowed: true }]);
      qc.setQueryData(branchRulesKey('p', 'shop', 'main'), sets);
    });
    expect(row).toContain(note);
  });

  it('says "may" where somebody can bypass it or it depends on the push', () => {
    const bypass = sets.map((s) => ({ ...s, bypass: ['Integration 7 (always)'] }));
    expect(blockingRules(repo, bypass)).toMatchObject([{ sure: 'may' }]);
    expect(view({ sets: bypass })).toContain('May bypass: Integration 7 (always)');
    const checks = [{ type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'Gate' }] } }];
    expect(ruleText(checks[0]!)).toBe('checks must pass first: Gate');
    expect(blockingRules(repo, [{ ...sets[0]!, rules: checks }])).toMatchObject([{ sure: 'may' }]);
  });

  it('nothing blocks: pull request repos, rules not enforced, rules about deleting and force pushes', () => {
    expect(blockingRules({ ...repo, integration: 'pull_request' }, sets)).toEqual([]);
    expect(blockingRules(repo, [{ ...sets[0]!, enforcement: 'evaluate' }])).toEqual([]);
    const own = [{ ...sets[0]!, rules: [{ type: 'deletion' }, { type: 'non_fast_forward' }] }];
    expect(blockingRules(repo, own)).toEqual([]);
    expect(view({ sets: own })).toContain('None of these rules refuses the merges');
  });

  it('empty, refused, not offered and failed', () => {
    expect(view({ sets: [] })).toContain('No ruleset applies to main');
    expect(view({ offer: 'refused', sets: null })).toContain('integrations.ops_read');
    expect(view({ offer: 'no', sets: null })).toContain('lists no branch rules');
    expect(view({ sets: null, error: new Error('needs Administration: Read') })).toContain('role="alert"');
  });
});
