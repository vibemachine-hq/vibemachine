// Background tasks and wake-ups (task VM-242): the waiting text, running times, the run page/status bar pieces.
import type { RunActivityView, RunBackgroundTask } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ActivityButton,
  BackgroundList,
  duration,
  inText,
  LeftoverLine,
  leftoverText,
  runningFor,
  WaitingChip,
  WaitingLine,
  waitingText,
} from './activity.js';
import { clock } from './format.js';

const NOW = Date.parse('2026-12-01T18:00:00Z');
const iso = (minFromNow: number) => new Date(NOW + minFromNow * 60_000).toISOString();

const task = (over: Partial<RunBackgroundTask>): RunBackgroundTask => ({
  id: 'toolu_1',
  task_id: 'bzr7',
  tool: 'Bash',
  description: 'Run the gate',
  command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
  status: 'running',
  started_at: iso(-8),
  ended_at: null,
  exit_code: null,
  output_path: null,
  summary: null,
  ...over,
});

const activity = (over: Partial<RunActivityView>): RunActivityView => ({
  run_id: '01M8RUN0000000000000000001',
  status: 'running',
  last_tool: null,
  subagent_calls: 0,
  last_event_at: null,
  background: [],
  wake: null,
  waiting: false,
  turn_ended: false,
  ...over,
});

describe('run activity (VM-242)', () => {
  it('times: in N min, durations, running for', () => {
    expect(inText(iso(12), NOW)).toBe('in 12 min');
    expect(inText(iso(65), NOW)).toBe('in 1h05');
    expect(inText(iso(-1), NOW)).toBe('due now');
    expect(duration(45)).toBe('45s');
    expect(duration(185)).toBe('3m05s');
    expect(duration(3720)).toBe('1h02m');
    expect(runningFor(task({}), NOW)).toBe('8m00s');
    expect(runningFor(task({ status: 'failed', ended_at: iso(-3) }), NOW)).toBe('5m00s');
  });

  it('waiting text: wake-up and open background tasks; nothing while working', () => {
    expect(waitingText(undefined, NOW)).toBeNull();
    expect(waitingText(activity({ background: [task({})] }), NOW)).toBeNull();
    const a = activity({
      waiting: true,
      wake: { at: iso(25), reason: 'check the gate' },
      background: [task({}), task({ id: 'toolu_2', status: 'completed', description: 'Build' })],
    });
    expect(waitingText(a, NOW)).toBe(`waiting · wakes at ${clock(iso(25))} (in 25 min) · background: Run the gate`);
    expect(waitingText(activity({ waiting: true, background: [task({ description: null })] }), NOW)).toBe(
      'waiting · background: scripts/gate.sh > /tmp/gate.log 2>&1',
    );
  });

  it('leftover line (VM-966): finished, waiting with the kill time and the commands; then killed; nothing without', () => {
    const cmd = 'until ! pgrep -f "tsc -b" >/dev/null; do sleep 3; done';
    const a = activity({ leftover: { until: iso(4), commands: [cmd], killed_at: null } });
    expect(leftoverText(a, NOW)).toBe(
      `finished, waiting for 1 leftover background command (kills at ${clock(iso(4))}, in 4 min)`,
    );
    const line = renderToString(<LeftoverLine activity={a} now={NOW} />);
    expect(line).toContain('Finished');
    expect(line).toContain('pgrep -f &quot;tsc -b&quot;');
    expect(leftoverText(activity({ leftover: { until: iso(4), commands: [], killed_at: null } }), NOW)).toMatch(
      /waiting for the session to exit/,
    );
    expect(leftoverText(activity({ leftover: { until: iso(0), commands: [cmd], killed_at: iso(0) } }), NOW)).toBe(
      `finished; leftover background commands killed at ${clock(iso(0))}`,
    );
    expect(leftoverText(activity({}), NOW)).toBeNull();
    expect(renderToString(<LeftoverLine activity={activity({ leftover: null })} now={NOW} />)).toBe('');
  });

  it('renders the waiting line with the reason, the chip with the wake time, and the list with statuses', () => {
    const a = activity({
      waiting: true,
      wake: { at: iso(25), reason: 'check the gate — проверка' },
      background: [
        task({}),
        task({ id: 'toolu_2', status: 'failed', exit_code: 2, ended_at: iso(-1), summary: 'lint' }),
      ],
    });
    const line = renderToString(<WaitingLine activity={a} now={NOW} />);
    expect(line).toContain('Waiting');
    expect(line).toContain('(in 25 min)');
    expect(line).toContain('check the gate — проверка');
    const chip = renderToString(<WaitingChip activity={a} />);
    expect(chip).toContain(`wakes ${clock(iso(25))}`);
    expect(chip).toContain('aria-label="waiting · wakes at');
    expect(chip).toContain('@xl:inline');
    expect(renderToString(<WaitingChip activity={a} short />)).not.toContain('@xl:inline');
    expect(renderToString(<WaitingChip activity={activity({})} />)).toBe('');
    const list = renderToString(<BackgroundList tasks={a.background} now={NOW} />);
    expect(list).toContain('running');
    expect(list).toContain('failed · exit 2');
    expect(list).toContain('scripts/gate.sh &gt; /tmp/gate.log 2&gt;&amp;1');
    expect(list).toContain('8m00s');
    expect(list).toContain('lint');
  });

  it('status bar control: wake time and running count while waiting, Background (n) while working, else nothing', () => {
    const wait = activity({ waiting: true, wake: { at: iso(25), reason: 'r' }, background: [task({})] });
    const html = renderToString(<ActivityButton activity={wait} />);
    expect(html).toContain('data-testid="session-activity"');
    expect(html).toMatch(/aria-label="Background tasks: 1 running · waiting · wakes at \d\d:\d\d/);
    expect(html).toContain(clock(iso(25)));
    const working = renderToString(<ActivityButton activity={activity({ background: [task({})] })} />);
    expect(working).toContain('Background');
    expect(working).toContain('(1)');
    expect(renderToString(<ActivityButton activity={activity({})} />)).toBe('');
    expect(renderToString(<ActivityButton activity={undefined} />)).toBe('');
  });
});
