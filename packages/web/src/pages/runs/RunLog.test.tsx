// Run system log view (VM-55): started entries fold into the entry that ends them; the view shows steps, durations,
// output of a failed step (open) and its hint; the runs list summary picks the failed step.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Run, RunLog, RunLogEntry } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { appendLogEntry, errorLines, FailedStep, foldSteps, runLogKey, RunLogView } from './RunLog.js';

const R = '01JRUN00000000000000ABCDEF';
let seq = 0;
const e = (over: Partial<RunLogEntry>): RunLogEntry => ({
  seq: ++seq,
  step: 'queued',
  state: 'info',
  at: '2026-11-29T10:00:00.000Z',
  duration_ms: null,
  source: 'master',
  detail: null,
  output: null,
  hint: null,
  ...over,
});

const failedLog = (): RunLogEntry[] => [
  e({ step: 'queued', detail: 'dev run started by scheduler (dev work: VM-1)' }),
  e({ step: 'placement', state: 'ok', detail: 'node pi5; claude opus (high)' }),
  e({ step: 'workspace', state: 'started', source: 'node', at: '2026-11-29T10:00:01.000Z' }),
  e({
    step: 'workspace',
    state: 'failed',
    source: 'node',
    at: '2026-11-29T10:00:03.500Z',
    duration_ms: 2500,
    output: 'workspace: remote transport file is not allowed on this node',
    hint: 'Check the repo remotes and their credentials (Repos page).',
  }),
  e({ step: 'end', state: 'failed', detail: 'failed: workspace: remote transport file is not allowed (by node)' }),
];

function render(node: ReactNode, items: RunLogEntry[]): string {
  const client = new QueryClient();
  client.setQueryData<RunLog>(runLogKey(R), { run_id: R, items });
  return renderToString(
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('run system log (VM-55)', () => {
  it('folds a started entry into the entry that ends it; an open one is running', () => {
    const rows = foldSteps([...failedLog(), e({ step: 'merge', state: 'started', at: '2026-11-29T10:01:00.000Z' })]);
    expect(rows.map((r) => `${r.entry.step}:${r.running ? 'running' : r.entry.state}`)).toEqual([
      'queued:info',
      'placement:ok',
      'workspace:failed',
      'end:failed',
      'merge:running',
    ]);
    expect(rows[2]!.startedAt).toBe('2026-11-29T10:00:01.000Z');
  });

  it('an info entry mid-step (a VRAM warning, VM-191) is its own row and leaves the step running', () => {
    const rows = foldSteps([
      e({ step: 'session', state: 'started', at: '2026-11-29T10:00:00.000Z' }),
      e({ step: 'session', state: 'info', at: '2026-11-29T10:05:00.000Z', detail: 'GPU memory above the limit' }),
    ]);
    expect(rows.map((r) => `${r.entry.step}:${r.running ? 'running' : r.entry.state}`)).toEqual([
      'session:running',
      'session:info',
    ]);
  });

  it('shows each step with its duration, the failed step’s output open and its fix hint; download offered', () => {
    const html = render(<RunLogView run={{ id: R } as Run} />, failedLog());
    expect(html).toContain('Placement');
    expect(html).toContain('node pi5; claude opus (high)');
    expect(html).toMatch(/data-step="workspace" data-state="failed"/);
    expect(html).toContain('2.5 s');
    expect(html).toMatch(/<details open=""[^>]*>[\s\S]*remote transport file is not allowed on this node/);
    expect(html).toContain('Check the repo remotes and their credentials');
    expect(html).toContain('Download');
    expect(render(<RunLogView run={{ id: R, status: 'succeeded' } as Run} />, [])).toContain(
      'No system log was recorded for this run',
    );
  });

  it('the runs list summary names the failed step with its output and hint', () => {
    const html = render(<FailedStep run={{ id: R, reason: 'workspace failed' }} href="/r" />, failedLog());
    expect(html).toContain('Workspace failed');
    expect(html).toContain('remote transport file is not allowed on this node');
    expect(html).toContain('Fix: Check the repo remotes');
    expect(html).toContain('href="/r?tab=log"');
  });

  it('without log steps the summary shows the run reason and no link to an empty log (VM-390)', () => {
    const html = render(<FailedStep run={{ id: R, reason: 'claude exited 1: API overloaded' }} href="/r" />, []);
    expect(html).toContain('Cause');
    expect(html).toContain('claude exited 1: API overloaded');
    expect(html).not.toContain('Open the run log');
    expect(html).not.toContain('No system log');
    expect(render(<FailedStep run={{ id: R, reason: null }} href="/r" />, [])).toContain(
      'No reason was recorded and the run has no system log.',
    );
  });

  it('the summary keeps the error lines of a long output, else its last lines', () => {
    const out = [
      'Cloning into x...',
      "fatal: transport 'file' not allowed",
      ...Array.from({ length: 20 }, (_, i) => `trace ${i}`),
    ];
    expect(errorLines(out.join('\n'))).toBe("fatal: transport 'file' not allowed");
    expect(errorLines(['a', 'b', 'c'].join('\n'))).toBe('a\nb\nc');
  });

  it('live entries join the loaded log in seq order, once', () => {
    const items = failedLog();
    const log = { run_id: R, items: items.slice(0, 2) };
    const late = appendLogEntry(appendLogEntry(log, items[3]!), items[2]!)!;
    expect(late.items.map((x) => x.seq)).toEqual(items.slice(0, 4).map((x) => x.seq));
    expect(appendLogEntry(late, items[2]!)).toBe(late);
    expect(appendLogEntry(undefined, items[0]!)).toBeUndefined();
  });
});

describe('empty log text by status (VM-371)', () => {
  it('never says the run ran before the log existed', async () => {
    const { emptyLogText } = await import('./RunLog.js');
    expect(emptyLogText({ status: 'running' })).toBe("Log lines appear as the run's steps start.");
    expect(emptyLogText({ status: 'queued' })).toMatch(/appear/);
    expect(emptyLogText({ status: 'succeeded' })).toBe('No system log was recorded for this run.');
    expect(emptyLogText({ status: 'idle' })).toBe('No system log for this session.');
    for (const s of ['running', 'failed', 'succeeded', 'idle', 'stopped']) {
      expect(emptyLogText({ status: s as Run['status'] })).not.toMatch(/before the log existed/);
    }
  });
});

describe('step details and sessions (VM-623)', () => {
  it('sets branch names, image tags, ENV names and versions as code', async () => {
    const { markIdentifiers } = await import('./RunLog.js');
    expect(markIdentifiers('workspace → vibem/run-01M8XW8W7MH5FBYYN5Z18GE8H5')).toBe(
      'workspace → `vibem/run-01M8XW8W7MH5FBYYN5Z18GE8H5`',
    );
    expect(markIdentifiers('image vibem-project-shop:3f9a1c0d2b7e4a51 (built)')).toBe(
      'image `vibem-project-shop:3f9a1c0d2b7e4a51` (built)',
    );
    expect(markIdentifiers('names: CLAUDE_CODE_OAUTH_TOKEN, VIBEM_TOKEN')).toBe(
      'names: `CLAUDE_CODE_OAUTH_TOKEN`, `VIBEM_TOKEN`',
    );
    expect(markIdentifiers('claude CLI 2.1.332.')).toBe('claude CLI `2.1.332`.');
    expect(markIdentifiers('node 1.2.3')).toBe('node `1.2.3`');
    // Plain words, amounts and parts already in backticks stay as they are.
    expect(markIdentifiers('limits 1 CPU, 256 MB; requests 0.1 CPUs')).toBe('limits 1 CPU, 256 MB; requests 0.1 CPUs');
    expect(markIdentifiers('run `git push origin main` again')).toBe('run `git push origin main` again');
  });

  it('the merge step links its pull request (VM-775)', async () => {
    const { splitUrls } = await import('./RunLog.js');
    expect(
      splitUrls(
        'vibem/run-01 (code) pull request #12 opened into main: https://gitea.example.com/vibem/code/pulls/12.',
      ),
    ).toEqual([
      'vibem/run-01 (code) pull request #12 opened into main: ',
      { url: 'https://gitea.example.com/vibem/code/pulls/12' },
      '.',
    ]);
    expect(splitUrls('merged into main')).toEqual(['merged into main']);
  });

  it('chat and controller runs are sessions in the empty text whatever their status', async () => {
    const { emptyLogText } = await import('./RunLog.js');
    expect(emptyLogText({ status: 'stopped', mode: 'chat' })).toBe('No system log for this session.');
    expect(emptyLogText({ status: 'failed', mode: 'controller' })).toBe('No system log for this session.');
    expect(emptyLogText({ status: 'stopped', mode: 'dev' })).toBe('No system log was recorded for this run.');
  });
});

describe('per-task merge steps in the run log (VM-1648)', () => {
  it('shows each task’s merge as a Merge row naming the task', () => {
    const html = render(<RunLogView run={{ id: R, status: 'running', mode: 'dev' } as Run} />, [
      e({ step: 'merge', state: 'ok', detail: 'SHO-7: vibem/run-x (workspace) merged into develop (fast-forward)' }),
      e({ step: 'merge', state: 'warn', detail: 'SHO-8: vibem/run-x (workspace) conflicts with develop (2 files)' }),
    ]);
    const text = html.replace(/<[^>]+>/g, '');
    expect(html.match(/data-step="merge"/g)).toHaveLength(2);
    expect(text).toContain('Mergeok');
    expect(text).toContain('SHO-7: vibem/run-x (workspace) merged into develop (fast-forward)');
    expect(text).toContain('SHO-8: vibem/run-x (workspace) conflicts with develop (2 files)');
  });
});
