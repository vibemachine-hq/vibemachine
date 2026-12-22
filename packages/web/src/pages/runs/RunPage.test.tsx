// Run view (tasks 65, 66): `/projects/:slug/runs/:id` and the runs list under the Runs tab.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { runsListKey } from './model.js';
import { taskKey } from '../board/model.js';
import {
  emptyFailedText,
  factsLine,
  FailedEmpty,
  RunDetails,
  runGpusText,
  runKey,
  runReasonText,
  phoneTaskStrip,
  RunTaskStrip,
  setupRetryLines,
  softStopText,
  SummaryRow,
} from './RunPage.js';
import { runLogKey } from './RunLog.js';
import { NODES_KEYS } from '../NodesPage.js';

const P = '01JPROJ0000000000000000001';
const R = '01JRUN00000000000000ABCDEF';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const run = {
  id: R,
  project_id: P,
  mode: 'dev',
  status: 'running',
  provider: 'claude',
  model: 'claude-opus-5-5',
  effort: 'medium',
  reason: null,
  created_at: new Date().toISOString(),
  started_at: new Date().toISOString(),
  ended_at: null,
  usage: { input: 48_000, output: 9_600, cache_read: 0, cache_write: 0, cost_usd: 0.96 },
  node_id: null,
  account_id: null,
  task_ids: [],
  branches: {},
  commits: [],
  takeover: false,
  lane_id: null,
} as unknown as Run;
const ended = {
  ...run,
  id: '01JRUN00000000000000FEDCBA',
  mode: 'test',
  status: 'failed',
  provider: 'codex',
  reason: 'tests failed',
  ended_at: new Date().toISOString(),
  commits: [{ repo: 'workspace', sha: 'abcdef1234567', message: 'fix: cart badge' }],
  branches: { workspace: 'vibem/run-x' },
  stamps: {
    vibem_version: '0.4.0',
    node_version: '0.4.0',
    cli_version: '0.172.0',
    cli_source: 'tools',
    image: 'vibemachine-run:dev',
    host_fingerprint: null,
    prompt_hash: 'deadbeefcafe0011',
    prompt_blocks: ['harness', 'mode'],
    options_hash: null,
    skills: [],
    mcp: [{ name: 'playwright', revision: 1, version: '0.0.40', tools: [] }],
    config_hash: null,
    permissions: {
      role: 'test',
      at: '2026-12-06T09:00:00.000Z',
      global: null,
      project: { nodes: { host_exec: 'allow' } },
      until: { global: null, project: { 'nodes.host_exec': '2026-12-06T11:00:00.000Z' } },
    },
  },
} as unknown as Run;

function render(path: string, setup?: (c: QueryClient) => void) {
  const c = new QueryClient();
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(runKey(R), run);
  c.setQueryData(runKey(ended.id), ended);
  // No system log steps: the failed run opens on its transcript, not on an empty log (VM-390).
  c.setQueryData(runLogKey(ended.id), { run_id: ended.id, items: [] });
  // Its permissions as fixed at its start (VM-900).
  c.setQueryData(['permissions', 'run', ended.id], {
    project_id: P,
    run_id: ended.id,
    fixed_at: '2026-12-06T09:00:00.000Z',
    roles: [
      {
        role: 'test',
        label: 'Test runs',
        changed: 1,
        entries: [
          {
            capability: 'nodes.host_exec',
            group: 'nodes',
            label: 'Run commands on a node host',
            danger: true,
            value: 'allow',
            source: 'project',
            key: 'nodes.host_exec',
            default: 'deny',
            until: '2026-12-06T11:00:00.000Z',
          },
        ],
      },
    ],
  });
  c.setQueryData(runsListKey(P, { group: 'all', mode: null }), {
    pages: [{ items: [run, ended], next_cursor: 'c2' }],
    pageParams: [undefined],
  });
  c.setQueryData(runsListKey(P, { group: 'active', mode: null }), {
    pages: [{ items: [], next_cursor: null }],
    pageParams: [undefined],
  });
  setup?.(c);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={path}>
        <Routes>
          <Route path="/projects/:slug/*" element={<ProjectPage />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('run view (tasks 65, 66)', () => {
  it('renders the run header and its transcript under the Runs tab', () => {
    const html = render(`/projects/shop/runs/${R}`);
    expect(html).toContain('run 00abcdef');
    expect(html).toContain('claude-opus-5-5 · effort medium');
    expect(html).toContain('in 48k · out 9.6k');
    // Task 382: labelled facts, read-only banner of a loop-driven live run, right column.
    expect(html).toContain('aria-label="Run facts"');
    expect(html).toContain('Read-only:');
    expect(html).toContain('aria-label="Run context"');
    expect(html).toContain('$0.96');
    expect(html).toContain('aria-label="Transcript"');
    expect(html).toContain('Loading the transcript');
    // A live run: Stop, and the steer box for a running Claude session.
    expect(html).toContain('>Stop</button>');
    expect(html).toContain('Send a note to the running agent');
  });

  it('an ended Codex run: no Stop or steer; details list commits, branches and versions', () => {
    const transcript = render(`/projects/shop/runs/${ended.id}`);
    expect(transcript).toContain('tests failed');
    expect(transcript).not.toContain('>Stop</button>');
    expect(transcript).not.toContain('Send a note');
    const html = render(`/projects/shop/runs/${ended.id}?tab=details`);
    expect(html).toContain('abcdef1');
    expect(html).toContain('fix: cart badge');
    expect(html).toContain('vibem/run-x');
    expect(html).toContain('0.172.0 · tools');
    expect(html).toContain('playwright@0.0.40');
    expect(html).toContain('deadbeefcafe · 2 blocks');
    expect(html).toContain('No task verified yet');
    expect(html).not.toContain('Loading the transcript');
    // Permissions fixed at its start (VM-900): role, the changed capability, its layer, expiry and danger.
    expect(html).toContain('Permissions');
    expect(html).toContain('Fixed at start');
    expect(html).toContain('Test runs');
    expect(html).toContain('nodes.host_exec');
    expect(html).toContain('dangerous');
    expect(html).toMatch(/ · project until /);
  });

  it('the Runs tab lists runs with links, filters and Load more', () => {
    const html = render('/projects/shop/runs');
    expect(html).not.toContain('coming in');
    expect(html).toContain(`href="/projects/shop/runs/${R}"`);
    expect(html).toContain(`href="/projects/shop/runs/${ended.id}"`);
    expect(html).toContain('run 00abcdef');
    expect(html).toContain('aria-label="Status"');
    expect(html).toContain('2+ runs');
    expect(html).toContain('Load more');
    expect(html).toContain('$0.96');
  });

  it('an empty filter result says so', () => {
    const html = render('/projects/shop/runs?status=active');
    expect(html).toContain('No runs match');
  });
});

describe('runGpusText (task VM-273)', () => {
  it('names the GPUs the run got, else what it asked for, else nothing', () => {
    const gpus = [
      { label: 'gpu0', vendor: 'nvidia' as const, index: 0, path: '/dev/dri/renderD128' },
      { label: 'arc', vendor: 'intel' as const, index: null, path: '/dev/dri/renderD129' },
    ];
    expect(runGpusText({ stamps: { gpus } as never, resources: { gpu: { count: 2 } } as never })).toBe(
      'gpu0 (nvidia #0), arc (intel)',
    );
    expect(
      runGpusText({
        stamps: {} as never,
        resources: { gpu: { count: 1, vendor: 'nvidia', min_vram_mb: 8000, vram_mb: 12000 } } as never,
      }),
    ).toBe('1 nvidia GPU ≥ 12000 MB requested');
    expect(runGpusText({ stamps: {} as never, resources: { gpu: { count: 2 } } as never })).toBe('2 GPUs requested');
    expect(runGpusText({ stamps: {} as never, resources: {} as never })).toBeNull();
  });
});

describe('chat/controller runs (VM-393)', () => {
  it('link to where the session continues and say why no task is linked', async () => {
    const { sessionLink, noTaskText } = await import('./RunPage.js');
    const p = { slug: 'shop' };
    expect(sessionLink({ id: '01ABC', mode: 'chat' }, p)).toEqual({
      to: '/projects/shop/chats/01ABC',
      label: 'Open in Chats',
    });
    expect(sessionLink({ id: '01ABC', mode: 'controller' }, p)).toEqual({
      to: '/projects/shop/controller',
      label: 'Open controller',
    });
    expect(sessionLink({ id: '01ABC', mode: 'dev' }, p)).toBeNull();
    for (const m of ['chat', 'controller', 'test'] as const) expect(noTaskText(m)).not.toMatch(/picked its work/);
    expect(noTaskText('dev')).toMatch(/picked its work/);
  });
});

describe('run reason (VM-623)', () => {
  it('a session ended by Fresh context reads as such', () => {
    expect(runReasonText({ mode: 'controller', reason: 'refreshed (by owner)' })).toBe(
      'Ended by Fresh context (owner) — the controller continues in a new session',
    );
    expect(runReasonText({ mode: 'chat', reason: 'refreshed (by owner; the message went to a new session)' })).toBe(
      'Ended by Fresh context (owner) — the chat continues in a new session',
    );
    expect(runReasonText({ mode: 'dev', reason: 'stopped by owner' })).toBe('stopped by owner');
  });
});

describe('soft stops (VM-1656)', () => {
  const soft = {
    kind: 'guard' as const,
    reason: 'api_calls guard exceeded (limit 500)',
    actor: 'system',
    at: '2026-12-12T10:00:00.000Z',
    until: '2026-12-12T10:02:00.000Z',
  };
  const stamps = { soft_stop: soft } as unknown as Run['stamps'];
  const commit = { repo: 'app', sha: 'a'.repeat(40), message: 'wip' } as unknown as Run['commits'][number];
  it('an ended soft stop says how many commits it saved', () => {
    expect(
      runReasonText({ mode: 'research', status: 'stopped', reason: soft.reason, stamps, commits: [commit, commit] }),
    ).toBe('stopped (guard): 2 commits saved — api_calls guard exceeded (limit 500)');
    expect(softStopText({ status: 'stopped', stamps, commits: [] })).toBe('stopped (guard): 0 commits saved');
    expect(softStopText({ status: 'succeeded', stamps, commits: [commit] })).toBe(
      'ended during a guard stop: 1 commit saved',
    );
  });
  it('a running soft stop says when the hard stop comes; none without a stamp', () => {
    expect(softStopText({ status: 'running', stamps })).toMatch(
      /^stopping \(guard\) at .+: asked to commit and hand off — api_calls guard exceeded/,
    );
    expect(softStopText({ status: 'stopped', stamps: {} as Run['stamps'] })).toBeNull();
  });
});

describe('a live run on a node that stopped reporting (VM-1233)', () => {
  const N = '01JNODE0000000000000000001';
  const withNode = (status: string, seenMinAgo: number) => (c: QueryClient) => {
    c.setQueryData(runKey(R), { ...run, node_id: N });
    c.setQueryData(NODES_KEYS.list, [
      {
        id: N,
        name: 'pi5-master',
        status,
        last_heartbeat: { at: new Date(Date.now() - seenMinAgo * 60_000).toISOString() },
      },
    ]);
  };

  it('the header says node offline in red, the steer hint and banner say the note cannot reach the agent now', () => {
    const html = render(`/projects/shop/runs/${R}`, withNode('unreachable', 7));
    const header = html.slice(0, html.indexOf('aria-label="Run view"'));
    expect(header).toContain('data-testid="run-node-down"');
    expect(header).toContain('node offline');
    expect(header).toContain('node pi5-master unreachable · last seen 7 min ago');
    expect(html).toContain('once node pi5-master reports again');
    expect(html).not.toContain('(the agent reads it at its next turn)');
    expect(html).toContain('Node pi5-master is offline: write the note now, Send works once the node reports again');
  });

  it('the Live tab transcript shows the node offline mark, not the pulsing live dot (VM-1346)', () => {
    const live = render(`/projects/shop/runs/${R}?tab=live`, withNode('unreachable', 7));
    expect(live).toContain('aria-label="Run monitor"');
    expect(live).toContain('data-testid="transcript-offline"');
    const online = render(`/projects/shop/runs/${R}?tab=live`, withNode('online', 0));
    expect(online).toContain('aria-label="Run monitor"');
    expect(online).not.toContain('data-testid="transcript-offline"');
  });

  it('a reporting node changes nothing', () => {
    const html = render(`/projects/shop/runs/${R}`, withNode('online', 0));
    expect(html).not.toContain('run-node-down');
    expect(html).not.toContain('node offline');
    expect(html).toContain('(the agent reads it at its next turn)');
    expect(html).toContain('Delivered at the agent&#x27;s next turn');
  });
});

describe('empty transcript of a failed or lost run (VM-1234)', () => {
  it("says what happened in the run's own word and why", () => {
    const at = new Date().toISOString();
    expect(
      emptyFailedText({
        status: 'lost',
        started_at: at,
        reason: 'the node restarted; the session is gone',
        mode: 'merge',
      }),
    ).toBe('The run was lost before its agent wrote anything: the node restarted; the session is gone.');
    expect(emptyFailedText({ status: 'failed', started_at: null, reason: 'no account.', mode: 'dev' })).toBe(
      'The run failed before the agent started: no account.',
    );
    expect(emptyFailedText({ status: 'failed', started_at: at, reason: null, mode: 'dev' })).toBe(
      'The run failed before its agent wrote anything.',
    );
  });

  it('links the Log only when it has steps', () => {
    const lost = { ...ended, status: 'lost', reason: 'the node restarted; the session is gone' } as Run;
    const html = (hasLog: boolean) =>
      renderToString(
        <StaticRouter location="/">
          <FailedEmpty run={lost} hasLog={hasLog} />
        </StaticRouter>,
      );
    expect(html(false)).toBe(
      'The run was lost before its agent wrote anything: the node restarted; the session is gone.',
    );
    expect(html(true)).toContain('href="/?tab=log"');
    expect(html(true)).toContain(' See the <a');
  });
});

describe('the run page fits 1280×800 (VM-1235)', () => {
  it('the project header is compact on a run page: one-line name, no plain scheduler line', () => {
    const runPage = render(`/projects/shop/runs/${R}`);
    const head = runPage.slice(
      runPage.indexOf('data-testid="project-head"'),
      runPage.indexOf('aria-label="Project sections"'),
    );
    expect(head).toMatch(/<h2 title="Shop" class="min-w-0 truncate font-\[650\]">/);
    expect(runPage).not.toContain('data-testid="project-scheduler-line"');
    const runs = render('/projects/shop/runs');
    expect(runs).toMatch(/<h2 title="Shop" class="inline font-\[650\] whitespace-normal break-words">/);
  });
});

describe('the live run keeps its transcript room at 1280×800 (VM-1235, attempt 2)', () => {
  const image = 'vibemachine-run:prod-4250c6c459f1@10.0.1.140:3200/vibemachine/run';
  const withImage = (c: QueryClient) =>
    c.setQueryData(runKey(R), { ...run, stamps: ended.stamps && { ...ended.stamps, image } });

  it('the image fact fills the rest of the first facts row from lg, cut, the full reference in its title', () => {
    const html = render(`/projects/shop/runs/${R}`, withImage);
    const facts = html.slice(html.indexOf('aria-label="Run facts"'));
    expect(facts).toMatch(
      /<div class="flex min-w-0 items-baseline gap-1.5 lg:flex-\[1_1_12rem\]"><dt[^>]*>image<\/dt>/,
    );
    expect(facts).toContain(`title="${image}"`);
    // The other facts keep their own width.
    expect(facts).toMatch(/<div class="flex min-w-0 items-baseline gap-1.5 "><dt[^>]*>node<\/dt>/);
  });

  it("the steer composer's hint keeps one line from lg, its full text in the title", () => {
    const html = render(`/projects/shop/runs/${R}`);
    const hint = html.slice(html.indexOf('data-testid="composer-hint"'));
    expect(hint).toMatch(
      /^data-testid="composer-hint" title="Delivered at the agent&#x27;s next turn[^"]* · Enter sends/,
    );
    expect(hint).toMatch(/^[^>]*lg:whitespace-nowrap/);
    expect(hint).toContain('lg:truncate');
  });
});

describe('Details › Usage of a run that never started (VM-1238)', () => {
  const details = (r: Run) =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <RunDetails run={r} project={project} />
        </StaticRouter>
      </QueryClientProvider>,
    );
  const usage = (html: string) => html.slice(html.indexOf('>Usage</h2>'), html.indexOf('>Versions</h2>'));

  it('says "–" like the runs list, not 0 / 0', () => {
    const never = {
      ...ended,
      started_at: null,
      usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, cost_usd: 0 },
    } as unknown as Run;
    const u = usage(details(never));
    expect(u).not.toMatch(/>0<|0 \/ 0/);
    expect(u.match(/>–</g)?.length).toBe(4);
  });

  it('a run that ran keeps its numbers', () => {
    const u = usage(details(ended));
    expect(u).toContain('>48k<');
    expect(u).toContain('0 / 0');
  });
});

describe('factsLine (VM-1632)', () => {
  const start = '2026-12-01T10:00:00Z';
  const now = Date.parse('2026-12-01T10:42:30Z');
  it('a live run: node · model · used / limit min', () => {
    const run = { model: 'claude-sonnet-5-5', started_at: start, ended_at: null, status: 'running' } as const;
    expect(factsLine(run, 'pi5', 60, now)).toBe('pi5 · claude-sonnet-5-5 · 42 / 60 min');
    expect(factsLine(run, '', null, now)).toBe('claude-sonnet-5-5 · 42 min');
  });
  it('an ended run: its duration, no limit', () => {
    const run = { model: 'm', started_at: start, ended_at: '2026-12-01T10:05:00Z', status: 'succeeded' } as const;
    expect(factsLine(run, 'pi5', 60, now)).toBe('pi5 · m · 5 min');
    expect(factsLine({ ...run, started_at: null }, 'pi5', 60, now)).toBe('pi5 · m');
  });
});

describe('per-task merges on the run page (VM-1648)', () => {
  it('the Branches card lists the tasks this run merged on review; other runs’ merges are left out', () => {
    const T = '01JTASK0000000000000000001';
    const T2 = '01JTASK0000000000000000002';
    const rec = (runId: string, sha: string, paths: string[]) => ({
      sha,
      at: new Date().toISOString(),
      run_id: runId,
      base: 'develop',
      paths,
    });
    const html = render(`/projects/shop/runs/${R}`, (c) => {
      c.setQueryData(runKey(R), { ...run, task_ids: [T, T2] });
      c.setQueryData(taskKey(T), {
        id: T,
        key: 'SHO-7',
        title: 'Cart',
        status: 'review',
        merged: { workspace: rec(R, 'abc1234def', ['a.ts', 'b.ts']), internal: rec('other', 'fff0000', []) },
      });
      c.setQueryData(taskKey(T2), { id: T2, key: 'SHO-8', title: 'Not merged', status: 'in_progress', merged: null });
    });
    expect(html).toContain('data-testid="run-task-merges"');
    expect(html).toContain('Merged per task');
    expect(html).toMatch(/SHO-7.*workspace.*develop.*abc1234.*2 files/s);
    expect(html).not.toContain('fff0000');
  });
});

describe('Details › Setup: why this model (VM-1674)', () => {
  const details = (r: Run) =>
    renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <RunDetails run={r} project={project} />
        </StaticRouter>
      </QueryClientProvider>,
    );
  const withStamps = (stamps: Record<string, unknown>) =>
    ({ ...ended, stamps: { ...(ended as Run).stamps, ...stamps } }) as unknown as Run;

  it('shows the reason and the deciding rule with its conditions and change', () => {
    const html = details(
      withStamps({
        model_reason: 'size S: cheaper model',
        model_rule: 'rule 5: modes dev · sizes S · providers claude → model claude-sonnet-5-5',
      }),
    );
    expect(html).toContain('Why this model');
    expect(html).toContain('size S: cheaper model');
    expect(html).toMatch(
      /data-testid="model-rule">rule 5: modes dev · sizes S · providers claude → model claude-sonnet-5-5</,
    );
  });

  it("names the task's run profile that decided it (VM-1911)", () => {
    const html = details(
      withStamps({
        model_reason: 'task VM-12 run profile: account claude-b, effort max; under it: model table (dev, claude)',
        model_profile: 'task VM-12 run profile: account claude-b, effort max',
      }),
    );
    expect(html).toContain('Why this model');
    expect(html).toMatch(/data-testid="model-profile">task VM-12 run profile: account claude-b, effort max</);
  });

  it('the mode profile alone: the reason without a rule line', () => {
    const html = details(withStamps({ model_reason: 'mode profile', model_rule: null }));
    expect(html).toContain('Why this model');
    expect(html).not.toContain('data-testid="model-rule"');
    expect(html).not.toContain('data-testid="model-profile"');
  });
});

describe('Details › Setup retries (VM-1744)', () => {
  it('lists each automatic retry with its cause and the next dispatch', () => {
    const attempts = [
      {
        at: '2026-12-13T15:00:10.000Z',
        reason: 'clone failed: stalled',
        node_id: 'n',
        retry_at: '2026-12-13T15:01:10.000Z',
      },
      {
        at: '2026-12-13T15:01:40.000Z',
        reason: 'clone failed: exit 143',
        node_id: 'n',
        retry_at: '2026-12-13T15:06:40.000Z',
      },
    ];
    expect(setupRetryLines(attempts)).toEqual([
      '1. 15:00 UTC: clone failed: stalled → again at 15:01',
      '2. 15:01 UTC: clone failed: exit 143 → again at 15:06',
    ]);
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <RunDetails
            run={{ ...ended, stamps: { ...ended.stamps, setup_retry: { attempts, next_at: null } } } as unknown as Run}
            project={project}
          />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('Setup retries');
    expect(html).toContain('2. 15:01 UTC: clone failed: exit 143 → again at 15:06');
  });
});

describe('the run summary row (VM-1925)', () => {
  it('shows the summary kept on the run, collapsed to its first line; nothing without one', () => {
    const html = renderToString(<SummaryRow run={{ summary: '## Added paging\n\nAll **list** endpoints page.' }} />);
    expect(html).toContain('Summary:');
    expect(html).toContain('Added paging');
    expect(html).toMatch(/<(strong|b)[^>]*>list<\/(strong|b)>/);
    expect(renderToString(<SummaryRow run={{ summary: null }} />)).toBe('');
    expect(renderToString(<SummaryRow run={{}} />)).toBe('');
  });
});

describe('the task above the transcript below lg (VM-2207)', () => {
  const T = '01JTASK0000000000000000003';
  it('the run page shows the task key as a board link, its title and status in a strip hidden from lg up', () => {
    const html = render(`/projects/shop/runs/${R}`, (c) => {
      c.setQueryData(runKey(R), { ...run, task_ids: [T] });
      c.setQueryData(taskKey(T), { id: T, key: 'SHO-9', title: 'Checkout totals', status: 'in_progress' });
    });
    const at = html.indexOf('data-testid="run-task-strip"');
    expect(at).toBeGreaterThan(-1);
    const strip = html.slice(html.lastIndexOf('<section', at), html.indexOf('</section>', at));
    expect(strip).toContain('lg:hidden');
    expect(strip).toContain('href="/projects/shop/board?task=SHO-9"');
    expect(strip).toContain('SHO-9');
    expect(strip).toContain('Checkout totals');
    expect(strip).toMatch(/in.progress/i);
    // Before the transcript, and the side column's Task card stays as it was (hidden below lg).
    expect(at).toBeLessThan(html.indexOf('aria-label="Run context"'));
    expect(html).toContain('max-lg:hidden');
  });

  it('phones get the task in the header row beside the actions, so the live transcript keeps its height (VM-2215)', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <RunTaskStrip run={{ task_ids: [T] }} project={{ slug: 'shop' }} phone />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toContain('data-testid="run-task-strip-phone"');
    expect(html).toContain('md:hidden');
    // Only on phones (no hidden second copy of the title on wide screens: e2e getByText stayed unique), only with a
    // task, and not when simple mode's heading names the task already.
    expect(phoneTaskStrip(true, false, { task_ids: [T] })).toBe(true);
    expect(phoneTaskStrip(false, false, { task_ids: [T] })).toBe(false);
    expect(phoneTaskStrip(true, true, { task_ids: [T] })).toBe(false);
    expect(phoneTaskStrip(true, false, { task_ids: [] })).toBe(false);
    // A page rendered without a phone query (server render, wide screens) holds no phone strip; the column's strip
    // shows from md to lg only.
    const page = render(`/projects/shop/runs/${R}`, (c) => {
      c.setQueryData(runKey(R), { ...run, task_ids: [T] });
      c.setQueryData(taskKey(T), { id: T, key: 'SHO-9', title: 'Checkout totals', status: 'in_progress' });
    });
    expect(page).not.toContain('data-testid="run-task-strip-phone"');
    const column = page.indexOf('data-testid="run-task-strip"');
    expect(page.slice(page.lastIndexOf('<section', column), column)).toContain('max-md:hidden lg:hidden');
  });

  it('a run without a task gets no strip', () => {
    const html = renderToString(
      <QueryClientProvider client={new QueryClient()}>
        <StaticRouter location="/">
          <RunTaskStrip run={{ task_ids: [] }} project={{ slug: 'shop' }} />
        </StaticRouter>
      </QueryClientProvider>,
    );
    expect(html).toBe('');
  });
});
