// Codex account limits from the session rollout (task 540).
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentEvent } from '@vibem/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexRolloutTail, codexRateWindows, lastRateLimits, rateWindowsOf } from './codex-limits.js';

// The shape of a real codex-cli rollout line (token_count with rate_limits).
const LINE = JSON.stringify({
  timestamp: '2026-11-25T10:40:00.000Z',
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: null,
    rate_limits: {
      limit_id: 'codex',
      limit_name: null,
      primary: { used_percent: 0.0, window_minutes: 300, resets_at: 1795620871 },
      secondary: { used_percent: 19.0, window_minutes: 10080, resets_at: 1795607388 },
      credits: { has_credits: false, unlimited: false, balance: '0' },
      plan_type: 'plus',
    },
  },
});

let tmp: string | undefined;
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = undefined;
});

describe('codex rollout limits (task 540)', () => {
  it('parses the newest rate_limits into primary/secondary windows', () => {
    const older = LINE.replace('"used_percent":19', '"used_percent":5');
    const limits = lastRateLimits(`{"cut line\n${older}\n${LINE}\n{"partial`);
    expect(rateWindowsOf(limits!)).toEqual({
      kind: 'rate_windows',
      windows: [
        { name: 'primary', utilization: 0, resetsAt: new Date(1795620871000).toISOString(), windowMinutes: 300 },
        { name: 'secondary', utilization: 0.19, resetsAt: new Date(1795607388000).toISOString(), windowMinutes: 10080 },
      ],
    });
    expect(lastRateLimits('{"type":"turn.completed"}')).toBeNull();
    expect(rateWindowsOf({ primary: null })).toBeNull();
  });

  it('finds the thread rollout under CODEX_HOME/sessions; missing → null', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'vibem-codex-home-'));
    const day = join(tmp, 'sessions', '2026', '11', '29');
    mkdirSync(day, { recursive: true });
    writeFileSync(join(day, 'rollout-2026-11-29T03-00-00-01aa-thread-x.jsonl'), `${LINE}\n`);
    expect((await codexRateWindows(tmp, '01aa-thread-x'))?.windows).toHaveLength(2);
    expect(await codexRateWindows(tmp, 'other')).toBeNull();
    expect(await codexRateWindows(join(tmp, 'nope'), '01aa-thread-x')).toBeNull();
  });
});

// VM-1984: a rollout codex-cli 0.177.4 wrote against a stub Responses server (two tool calls, then the usage limit:
// a 429 with 100 % primary), instructions and the session header dropped. Primary 10 % → 20 % → 100 %.
const RECORDED = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '../test/fixtures/codex-rollout/usage-limit.jsonl'),
  'utf8',
).split('\n');

describe('codex rollout tail while the session runs (VM-1984)', () => {
  const THREAD = '01a275c5-731d-7381-bde8-43e25ad0c9dc';
  function setup(opts: { fromEnd?: boolean; resendMs?: number } = {}) {
    tmp = mkdtempSync(join(tmpdir(), 'vibem-codex-tail-'));
    const day = join(tmp, 'sessions', '2026', '12', '14');
    mkdirSync(day, { recursive: true });
    const file = join(day, `rollout-2026-12-14T18-16-44-${THREAD}.jsonl`);
    const sent: AgentEvent[][] = [];
    let now = Date.parse('2026-12-14T18:17:00Z');
    const tail = new CodexRolloutTail(tmp, THREAD, {
      ...opts,
      now: () => now,
      emit: async (events) => void sent.push(events),
    });
    // Line `n` of the recording is written up to (and not including) `upTo`.
    let written = 0;
    const write = (upTo: number, partial = '') => {
      appendFileSync(
        file,
        RECORDED.slice(written, upTo)
          .map((l) => `${l}\n`)
          .join('') + partial,
      );
      written = upTo;
    };
    const at = (pred: (l: string) => boolean, from = 0) => RECORDED.findIndex((l, i) => i >= from && pred(l));
    return { tail, sent, write, at, file, tick: (ms: number) => (now += ms) };
  }
  const primary = (evs: AgentEvent[]) =>
    (evs.find((e) => e.kind === 'rate_windows') as Extract<AgentEvent, { kind: 'rate_windows' }> | undefined)
      ?.windows[0]?.utilization;
  const live = (evs: AgentEvent[]) =>
    evs.filter((e): e is Extract<AgentEvent, { kind: 'usage_live' }> => e.kind === 'usage_live');

  it('sends each model call as usage_live and the windows as they rise, up to the limit', async () => {
    const { tail, sent, write, at } = setup();
    // No file yet (the thread just started): nothing to send, no error.
    await tail.poll();
    expect(sent).toEqual([]);
    const first = at((l) => l.includes('"token_count"'));
    write(first + 1);
    await tail.poll();
    expect(sent).toHaveLength(1);
    expect(primary(sent[0]!)).toBe(0.1);
    expect(live(sent[0]!)).toEqual([
      {
        kind: 'usage_live',
        model: '',
        id: 'codex-107',
        stream: '',
        usage: { input: 90, output: 7, cache_read: 10, cache_write: 0, requests: 1, reasoning: 2 },
      },
    ]);
    // Nothing new: nothing sent (unchanged windows wait for the resend interval).
    await tail.poll();
    expect(sent).toHaveLength(1);
    // The second call, then the limit report repeating its totals with primary at 100 %; a cut last line waits.
    write(RECORDED.length - 1, '{"timestamp":"2026-12-14T18:16:45.000Z","type":"event_');
    await tail.poll();
    expect(sent).toHaveLength(2);
    expect(live(sent[1]!).map((e) => [e.id, e.usage.input, e.usage.cache_read])).toEqual([['codex-314', 190, 10]]);
    expect(primary(sent[1]!)).toBe(1);
    const secondary = (sent[1]!.at(-1) as Extract<AgentEvent, { kind: 'rate_windows' }>).windows[1];
    expect(secondary).toEqual({
      name: 'secondary',
      utilization: 0.4,
      resetsAt: new Date(1797500000_000).toISOString(),
      windowMinutes: 10080,
    });
    // The process ended: the windows go out once more, even unchanged.
    await tail.finish();
    expect(sent).toHaveLength(3);
    expect(sent[2]!.map((e) => e.kind)).toEqual(['rate_windows']);
  });

  it('resends unchanged windows after the resend interval, so the report stays current', async () => {
    const { tail, sent, write, at, tick } = setup({ resendMs: 60_000 });
    write(at((l) => l.includes('"token_count"')) + 1);
    await tail.poll();
    tick(30_000);
    await tail.poll();
    expect(sent).toHaveLength(1);
    tick(30_000);
    await tail.poll();
    expect(sent.map((e) => e.map((x) => x.kind))).toEqual([['usage_live', 'rate_windows'], ['rate_windows']]);
  });

  it("counts nothing between a turn's exact usage and the next turn", async () => {
    const { tail, sent, write, at } = setup();
    const first = at((l) => l.includes('"token_count"'));
    write(first + 1);
    // turn.completed arrived before the poll saw the call: its exact usage covers it.
    await tail.settle();
    expect(live(sent.flat())).toEqual([]);
    expect(primary(sent[0]!)).toBe(0.1);
    write(at((l) => l.includes('"token_count"'), first + 1) + 1);
    await tail.poll();
    expect(live(sent.flat())).toEqual([]);
    // The next turn counts again.
    tail.turnStarted();
    write(RECORDED.length - 1);
    await tail.poll();
    expect(live(sent.flat())).toEqual([]); // the limit report repeats the totals: no new call
    expect(primary(sent.at(-1)!)).toBe(1);
  });

  it('a resumed thread starts at the end of its rollout', async () => {
    const { tail, sent, write, at } = setup({ fromEnd: true });
    write(at((l) => l.includes('"token_count"')) + 1);
    await tail.poll();
    expect(sent).toEqual([]);
    write(RECORDED.length - 1);
    await tail.poll();
    expect(live(sent.flat()).map((e) => e.id)).toEqual(['codex-314']);
  });
});
