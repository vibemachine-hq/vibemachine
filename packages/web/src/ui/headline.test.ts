import type { SchedulerStatus } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { headlineRun, projectHeadline, runText } from './headline.js';
import type { StatusItem } from './status.js';

type Entry = SchedulerStatus['projects'][number];
const entry = (over: Partial<Entry> = {}): Entry =>
  ({ project_id: 'P1', slug: 'shop', state: 'running', reason: 'dev run', ...over }) as Entry;
const item = (key: string, text: string): StatusItem => ({ key, text, tone: 'red', short: text, order: 1 });
const node = item('node-N1', 'node pi5-master unreachable · last seen 3 min ago · 1 run waits for it');
const base = {
  slug: 'shop',
  items: [node],
  entry: entry(),
  limited: 'codex-pi limited until 02:51',
  running: 'Dev run on SM-1',
  phase: '36 min of 4 h dev phase',
  bannerSaysIt: false,
};

describe('the project header names the most important fact (VM-2756)', () => {
  it('blocked, then an unreachable node, then a limited account, then what runs', () => {
    const cannot = { reason: 'no nodes have joined this master', since: '2026-12-23T00:00:00Z' };
    const blocked = projectHeadline({ ...base, entry: entry({ state: 'waiting', cannot_start: cannot }) });
    expect(blocked).toMatchObject({ kind: 'blocked', tone: 'red', action: { label: 'Open Nodes', to: '/nodes' } });
    const simple = (over: Partial<Entry>) =>
      projectHeadline({ ...base, items: [], limited: null, running: null, mode: 'simple', entry: entry(over) });
    expect(simple({ state: 'waiting', cannot_start: cannot })).toMatchObject({
      text: 'Runs cannot start: No machine has joined yet: add a machine so runs have somewhere to run.',
      action: { label: 'Open Machines', to: '/nodes' },
    });
    const raw = { ...cannot, reason: 'no node can take the run: pi: unreachable' };
    expect(simple({ state: 'waiting', cannot_start: raw }).text).toBe(
      'Runs cannot start: No machine can take the run: pi is offline.',
    );
    expect(simple({ state: 'ready', reason: 'dev run starts on the next pass' }).text).toMatch(
      /^Next: Build run starts/,
    );
    expect(projectHeadline(base)).toEqual({ kind: 'node', tone: 'red', text: node.text });
    expect(projectHeadline({ ...base, items: [] })).toEqual({ kind: 'limited', tone: 'red', text: base.limited });
    expect(projectHeadline({ ...base, items: [], limited: null })).toEqual({
      kind: 'running',
      tone: null,
      text: 'Dev run on SM-1 · 36 min of 4 h dev phase',
    });
  });

  it('with nothing running: draining, a full review queue, the scheduler’s words, else "No run now"', () => {
    const idle = { ...base, limited: null, running: null, entry: entry({ state: 'waiting', reason: 'paused' }) };
    const queue = item('review-queue', 'Dev paused: 15 in review, limit 15');
    expect(projectHeadline({ ...idle, items: [queue, item('draining', 'Pause after cycle')] }).kind).toBe('draining');
    expect(projectHeadline({ ...idle, items: [queue] }).text).toBe(queue.text);
    expect(projectHeadline({ ...idle, items: [] }).text).toBe('Waiting: paused');
    expect(projectHeadline({ ...idle, items: [], bannerSaysIt: true }).text).toBe(
      'No run now · 36 min of 4 h dev phase',
    );
    expect(projectHeadline({ ...idle, items: [], entry: undefined, phase: null }).text).toBe('No run now');
  });

  it('names a work run with a task before sessions and counts the others', () => {
    const run = (mode: string, task_ids: string[] = [], over = {}) => ({
      project_id: 'P1',
      status: 'running',
      mode,
      task_ids,
      ...over,
    });
    const live = headlineRun(
      [run('controller'), run('dev'), run('test', ['T1']), run('dev', ['T2'], { status: 'succeeded' })],
      'P1',
    )!;
    expect(live.run.task_ids).toEqual(['T1']);
    const task = { key: 'SM-1', title: 'Checkout' };
    expect(runText(live, task, false)).toBe('Test run on SM-1 · 2 more runs');
    expect(runText(live, task, true)).toBe('Working on SM-1 Checkout');
    expect(runText({ run: run('controller'), more: 0 }, null, false)).toBe('Controller session');
    expect(headlineRun([run('dev', [], { project_id: 'P2' })], 'P1')).toBeNull();
  });
});
