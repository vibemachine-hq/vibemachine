// Simple mode's run view (VM-2201, research VM-2180 page C): essentials first, engineering detail behind More and
// Details; expert mode renders as before.
import type { QueryClient } from '@tanstack/react-query';
import type { Project, Run } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes } from 'react-router';
import { describe, expect, it, beforeAll } from 'vitest';
import { buildBlocks } from '../../transcript/model.js';
import { claudeFixture } from '../../transcript/testing.js';
import { TranscriptView } from '../../transcript/Transcript.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { taskKey } from '../board/model.js';
import { projectKey, ProjectPage } from '../ProjectPage.js';
import { runTabs, runViewParts, runsListKey, splitRunFacts } from './model.js';
import { readOnlyText, runHeadingText, runKey } from './RunPage.js';
import { runLogKey } from './RunLog.js';
import { NODES_KEYS } from '../nodeModel.js';
import { preloadPages } from '../../ui/lazyPage.js';

// Pages load on demand (VM-3085); a server render shows only loaded ones.
beforeAll(() => preloadPages());

const P = '01JPROJ0000000000000000001';
const R = '01JRUN00000000000000ABCDEF';
const E = '01JRUN00000000000000FEDCBA';
const T = '01JTASK0000000000000000001';
const N = '01JNODE0000000000000000001';
const project = { id: P, slug: 'shop', name: 'Shop', status: 'active', version: 1 } as unknown as Project;
const live = {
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
  node_id: N,
  runtime: 'docker',
  account_id: null,
  session_ref: 'sess-1',
  task_ids: [T],
  branches: { workspace: 'vibem/run-x' },
  commits: [],
  takeover: false,
  lane_id: null,
  stamps: {
    vibem_version: '0.5.0',
    node_version: '0.5.0',
    cli_version: '2.1.0',
    cli_source: 'tools',
    image: 'vibemachine-run:dev',
    host_fingerprint: null,
    prompt_hash: null,
    prompt_blocks: [],
    options_hash: null,
    skills: [],
    mcp: [],
    config_hash: null,
  },
} as unknown as Run;
const ended = {
  ...live,
  id: E,
  status: 'succeeded',
  ended_at: new Date().toISOString(),
  session_ref: null,
  commits: [{ repo: 'workspace', sha: 'abcdef1234567', message: 'feat: cart badge' }],
} as unknown as Run;

const seed = (c: QueryClient) => {
  c.setQueryData(projectKey('shop'), project);
  c.setQueryData(runKey(R), live);
  c.setQueryData(runKey(E), ended);
  c.setQueryData(runLogKey(E), { run_id: E, items: [] });
  c.setQueryData(taskKey(T), { id: T, key: 'SHO-7', title: 'Cart badge shows the item count', status: 'in_progress' });
  c.setQueryData(NODES_KEYS.list, [{ id: N, name: 'pi5', status: 'online', last_seen_at: new Date().toISOString() }]);
  for (const group of ['all', 'active'] as const) {
    c.setQueryData(runsListKey(P, { group, mode: null }), {
      pages: [{ items: [live, ended], next_cursor: null }],
      pageParams: [undefined],
    });
  }
};
const page = (id: string) =>
  renderBothModes(
    <Routes>
      <Route path="/projects/:slug/*" element={<ProjectPage />} />
    </Routes>,
    { location: `/projects/shop/runs/${id}`, seed },
  );
/** The labels of the run view's tab bar. */
const tabs = (html: string) => {
  const bar = /aria-label="Run view"[\s\S]*?<\/div>/.exec(html)?.[0] ?? '';
  return [...bar.matchAll(/>(Transcript|Live|Log|Artifacts|Details)</g)].map((m) => m[1]);
};

describe('run view deciders per mode (VM-2201)', () => {
  it('tabs: simple shows Transcript, Artifacts, Details; Live / Log only when the URL opens them', () => {
    expect(runTabs('expert', true)).toEqual(['transcript', 'live', 'log', 'artifacts', 'details']);
    expect(runTabs('expert', false)).toEqual(['transcript', 'log', 'artifacts', 'details']);
    expect(runTabs('simple', true)).toEqual(['transcript', 'artifacts', 'details']);
    expect(runTabs('simple', false)).toEqual(['transcript', 'artifacts', 'details']);
    expect(runTabs('simple', false, 'log')).toEqual(['transcript', 'log', 'artifacts', 'details']);
  });

  it('parts: expert keeps everything, simple drops lane, Terminal, Take over, Branches and the limit source', () => {
    expect(Object.values(runViewParts('expert')).filter(Boolean)).toHaveLength(6);
    expect(runViewParts('expert')).toMatchObject({ leanTranscript: false });
    expect(runViewParts('simple')).toEqual({
      lane: false,
      terminal: false,
      takeover: false,
      branches: false,
      limitSource: false,
      leanTranscript: true,
      manage: false,
    });
  });

  it('facts: simple shows the time facts, node / account / model / cost behind More, the rest only in Details', () => {
    const keys = ['node', 'account', 'model', 'image', 'gpu', 'tokens', 'cost', 'peak memory', 'started', 'ended'];
    expect(splitRunFacts(keys, 'expert')).toEqual({ shown: keys, more: [] });
    expect(splitRunFacts(keys, 'simple')).toEqual({
      shown: ['started', 'ended'],
      more: ['node', 'account', 'model', 'cost'],
    });
  });

  it('the read-only words are one sentence and speak of a note only when there is a field for it (VM-2743)', () => {
    expect(readOnlyText(live)).toBe('A note below reaches the agent at its next turn.');
    expect(readOnlyText({ ...live, status: 'queued' })).not.toContain('note');
  });

  it('a run without a task is named by its mode in words (VM-2743)', () => {
    expect(runHeadingText('controller')).toBe('Controller session');
    expect(runHeadingText('test')).toBe('Test run');
  });
});

describe('run page per mode (VM-2201)', () => {
  it('a live run: simple leads with the task, hides Terminal / Take over / Live / Log / Branches, folds facts', () => {
    const { simple, expert } = page(R);
    // Header.
    for (const html of [simple, expert]) {
      expect(html).toContain('run 00abcdef');
      expect(html).toContain('data-testid="run-task-heading"');
      // The one task is the heading; no Task card or strip repeats it (VM-2743).
      expect(html).toContain('title="Cart badge shows the item count"');
      expect(html).not.toContain('>Task</');
      expect(html).not.toContain('data-testid="run-task-strip"');
    }
    for (const s of ['>Terminal<', '>Take over<']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    // Tabs.
    expect(tabs(expert)).toEqual(['Transcript', 'Live', 'Log', 'Artifacts', 'Details']);
    expect(tabs(simple)).toEqual(['Transcript', 'Artifacts', 'Details']);
    // Facts: node / model behind More, image only in Details.
    expect(simple).toContain('data-testid="run-facts-more"');
    expect(expert).not.toContain('data-testid="run-facts-more"');
    expect(expert).toMatch(/<dt[^>]*>image<\/dt>/);
    expect(simple).not.toMatch(/<dt[^>]*>image<\/dt>/);
    const more = /data-testid="run-facts-more"[\s\S]*?<\/details>/.exec(simple)?.[0] ?? '';
    expect(more).toMatch(/<dt[^>]*>model<\/dt>/);
    expect(more).toMatch(/<dt[^>]*>node<\/dt>/);
    // Side column.
    expect(expert).toContain('>Branches<');
    expect(simple).not.toContain('>Branches<');
    // Banner.
    expect(expert).toMatch(/data-testid="read-only-banner"[\s\S]*?Take over/);
    expect(simple).toContain('data-testid="read-only-banner"');
    expect(simple).not.toMatch(/data-testid="read-only-banner"[^]*?Take over[^]*?<\/p>/);
  });

  it('an ended run: no Log tab in simple mode, no Branches card; expert keeps both', () => {
    const { simple, expert } = page(E);
    expect(tabs(expert)).toEqual(['Transcript', 'Log', 'Artifacts', 'Details']);
    expect(tabs(simple)).toEqual(['Transcript', 'Artifacts', 'Details']);
    expect(expert).toMatch(/<dt[^>]*>commits<\/dt>/);
    expect(simple).not.toMatch(/<dt[^>]*>commits<\/dt>/);
    expect(simple).toMatch(/<dt[^>]*>ended<\/dt>/);
    expect(expert).toContain('>Branches<');
    expect(simple).not.toContain('>Branches<');
  });
});

describe('lean run transcript (VM-2201)', () => {
  it('drops the Tools chip, Expand all, the session line and per-turn usage rows', () => {
    const { items, facts } = claudeFixture();
    const blocks = buildBlocks(items, facts);
    const expert = renderToString(<TranscriptView blocks={blocks} />);
    const simple = renderToString(<TranscriptView blocks={blocks} lean />);
    for (const s of ['session ab830ce3-7e86', 'data-testid="usage-line"', 'Expand all tool calls', '>Tools<']) {
      expect(expert, s).toContain(s);
      expect(simple, s).not.toContain(s);
    }
    // The chips count and the facts have the tokens: no stats line in either mode (VM-2743).
    expect(expert).not.toMatch(/\d+ msg · /);
    expect(simple).not.toMatch(/\d+ msg · /);
    // The conversation and the tool calls stay (collapsed), with All / Messages / Problems.
    expect(simple).toContain('pineapple');
    expect(simple).toContain('>Read<');
    for (const chip of ['>All<', '>Messages<', '>Problems<']) expect(simple, chip).toContain(chip);
  });
});
