// Run view (tasks 65, 66): `/projects/:slug/runs/:id` and the runs list under the Runs tab.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { runsListKey } from './model.js';
import { runGpusText, runKey, runReasonText } from './RunPage.js';
import { runLogKey } from './RunLog.js';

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

function render(path: string) {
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
