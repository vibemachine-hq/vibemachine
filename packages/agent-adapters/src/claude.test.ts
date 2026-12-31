// Claude Code adapter (task 37) against recorded and synthetic stream-json fixtures (test/fixtures/claude/README.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEvent } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from './claude.js';
import { isShortThrottle, limitFromText, resetFromText } from './limits.js';

/** Output tokens of the n-th assistant line of the tool-call fixture. */
const ctxOut = (n: number) =>
  fixture('tool-call')
    .filter((l) => l.includes('"type":"assistant"'))
    .map((l) => JSON.parse(l) as { message: { usage: { output_tokens?: number } } })[n]!.message.usage.output_tokens ??
  0;

const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '..', 'test', 'fixtures', 'claude', `${name}.jsonl`), 'utf8').split('\n');
const NOW = new Date('2026-11-25T10:00:00Z');
const adapter = new ClaudeCodeAdapter({ now: () => NOW });
const parseAll = (lines: string[]) => lines.flatMap((l) => adapter.parse(l));
const ofKind = <K extends AgentEvent['kind']>(events: AgentEvent[], kind: K) =>
  events.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === kind);

describe('ClaudeCodeAdapter.command', () => {
  it('runs claude -p with stream-json in/out, model, effort, strict MCP config and the prompt on stdin', () => {
    const cmd = adapter.command({
      runId: 'R1',
      prompt: 'Do the task.\n"quoted"',
      model: 'opus',
      effort: 'high',
      cwd: '/ws',
      mcpConfigPath: '/meta/mcp.json',
      env: { VIBEM_TOKEN: 'x' },
    });
    expect(cmd.argv).toEqual([
      'claude',
      '-p',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--verbose',
      '--model',
      'opus',
      '--effort',
      'high',
      '--permission-mode',
      'bypassPermissions',
      '--mcp-config',
      '/meta/mcp.json',
      '--strict-mcp-config',
    ]);
    expect(cmd.env).toEqual({ VIBEM_TOKEN: 'x' });
    // As container root the CLI needs the sandbox marker to bypass permissions (task 139).
    const root = adapter.command({ runId: 'R1', prompt: 'p', model: 'opus', effort: 'low', cwd: '/ws', root: true });
    expect(root.env).toEqual({ IS_SANDBOX: '1' });
    expect(root.argv).toContain('bypassPermissions');
    const allowed = adapter.command({
      runId: 'R1',
      prompt: 'p',
      model: 'opus',
      effort: 'low',
      cwd: '/ws',
      allowedTools: ['mcp__s__a', 'mcp__s__b'],
    });
    expect(allowed.argv.slice(-3)).toEqual(['--strict-mcp-config', '--allowedTools', 'mcp__s__a,mcp__s__b']);
    // Skills arrive as a session-only plugin (task 145).
    const skills = adapter.command({
      runId: 'R1',
      prompt: 'p',
      model: 'opus',
      effort: 'low',
      cwd: '/ws',
      pluginDirs: ['/tmp/vibem-skills/vibem'],
    });
    expect(skills.argv.slice(-3)).toEqual(['--strict-mcp-config', '--plugin-dir', '/tmp/vibem-skills/vibem']);
    expect(cmd.stdin!.endsWith('\n')).toBe(true);
    expect(JSON.parse(cmd.stdin!)).toEqual({
      type: 'user',
      message: { role: 'user', content: 'Do the task.\n"quoted"' },
    });
  });

  it('keeps stdin open for steer messages, which are owner-marked user messages (task 316)', () => {
    const cmd = adapter.command({ runId: 'R', prompt: 'p', model: 'm', effort: 'low', cwd: '/ws' });
    expect(cmd.stdinOpen).toBe(true);
    const line = adapter.steer('skip the "e2e" suite');
    expect(line.endsWith('\n')).toBe(true);
    const msg = JSON.parse(line) as { type: string; message: { role: string; content: string } };
    expect(msg).toMatchObject({ type: 'user', message: { role: 'user' } });
    expect(msg.message.content).toMatch(/^\[Message from the owner while you work[^\]]*\]\nskip the "e2e" suite$/);
  });

  it('attached images become base64 image blocks after the text (prompt, messages, steer; task 537)', () => {
    const img = { mediaType: 'image/png', data: 'iVBORw0KGgo=', path: '/ws/attachments/2026-11-29/a.png' };
    const block = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } };
    const cmd = adapter.command({ runId: 'R', prompt: 'look', model: 'm', effort: 'low', cwd: '/ws', images: [img] });
    expect(JSON.parse(cmd.stdin!)).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'look' }, block] },
    });
    const msg = JSON.parse(adapter.userMessage('and this', [img, img])) as { message: { content: unknown[] } };
    expect(msg.message.content).toEqual([{ type: 'text', text: 'and this' }, block, block]);
    const steer = JSON.parse(adapter.steer('see', [img])) as { message: { content: { type: string }[] } };
    expect(steer.message.content.map((c) => c.type)).toEqual(['text', 'image']);
    // Without images the content stays a plain string.
    expect(JSON.parse(adapter.userMessage('plain', [])).message.content).toBe('plain');
  });

  it('messages carry their id and are reported once the session took them (VM-3158)', () => {
    const id = '0190a5b2-7c00-7000-8000-000000000001';
    const spec = { runId: 'R', prompt: 'p', model: 'haiku', effort: 'low', cwd: '/' };
    const cmd = adapter.command({ ...spec, promptId: id, reportInput: true });
    expect(cmd.argv).toContain('--replay-user-messages');
    expect(JSON.parse(cmd.stdin!)).toMatchObject({ type: 'user', uuid: id });
    expect(adapter.command(spec).argv).not.toContain('--replay-user-messages');
    const sent = JSON.parse(adapter.userMessage('hi', [], id)) as object;
    expect(sent).toMatchObject({ uuid: id });
    expect(adapter.parse(JSON.stringify({ ...sent, isReplay: true }))).toEqual([{ kind: 'input_read', id }]);
    expect(adapter.parse(JSON.stringify(sent))).toEqual([]);
  });

  it('resumes by session id; without an MCP config no servers are loaded; unknown effort is refused', () => {
    const cmd = adapter.command({
      runId: 'R',
      prompt: 'p',
      model: 'haiku',
      effort: 'low',
      cwd: '/',
      resumeSessionId: 'S-1',
    });
    expect(cmd.argv.slice(-3)).toEqual(['--strict-mcp-config', '--resume', 'S-1']);
    expect(cmd.argv).not.toContain('--mcp-config');
    expect(() => adapter.command({ runId: 'R', prompt: 'p', model: 'haiku', effort: 'turbo', cwd: '/' })).toThrow(
      /unknown effort/,
    );
    expect(adapter.capabilities.effortLevels).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });
});

describe('ClaudeCodeAdapter.parse (recorded runs)', () => {
  it('normal run with a tool call: session, tool, text, usage of the turn, result', () => {
    const events = parseAll(fixture('tool-call'));
    expect(events.map((e) => e.kind)).toEqual([
      'session',
      'tool',
      'usage_live',
      'context',
      'rate_windows',
      'text',
      'usage_live',
      'context',
      'usage',
      'context',
      'result',
    ]);
    // Task VM-938: each call's usage while the turn runs, keyed by the message id, main session stream ''.
    expect(ofKind(events, 'usage_live')).toEqual([
      {
        kind: 'usage_live',
        model: 'claude-haiku-5-5',
        id: 'msg_011ChPRGQE79eP337pCF55jQ',
        stream: '',
        usage: { input: 2, output: 16, cache_read: 11839, cache_write: 6667, requests: 1 },
      },
      {
        kind: 'usage_live',
        model: 'claude-haiku-5-5',
        id: 'msg_011ChPRGUf1M4ZxxU9uKctLv',
        stream: '',
        usage: { input: 2, output: 6, cache_read: 18506, cache_write: 110, requests: 1 },
      },
    ]);
    // Task VM-78: each top-level call's prompt + output, and the main model's window from the result.
    expect(ofKind(events, 'context')).toEqual([
      { kind: 'context', tokens: 18508 + ctxOut(0), model: 'claude-haiku-5-5' },
      { kind: 'context', tokens: 18618 + ctxOut(1), model: 'claude-haiku-5-5' },
      { kind: 'context', window: 1000000, model: 'claude-haiku-5-5' },
    ]);
    // Task 528: the account-wide windows of every rate_limit_event, not only rejected ones.
    expect(events.find((e) => e.kind === 'rate_windows')).toEqual({
      kind: 'rate_windows',
      windows: [
        {
          name: 'five_hour',
          utilization: 0.34,
          resetsAt: new Date(1795609800 * 1000).toISOString(),
          status: 'allowed',
        },
        {
          name: 'seven_day',
          utilization: 0.09,
          resetsAt: new Date(1795834800 * 1000).toISOString(),
          status: 'allowed',
        },
      ],
    });
    expect(events[0]).toEqual({
      kind: 'session',
      sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5',
      commands: ['deep-research', 'design', 'design-sync'],
    });
    expect(events[1]).toEqual({ kind: 'tool', name: 'Read', input: { file_path: '/workspace/note.txt' } });
    expect(ofKind(events, 'text')[0]).toEqual({ kind: 'text', text: 'pineapple' });
    expect(ofKind(events, 'usage')[0]).toEqual({
      kind: 'usage',
      model: 'claude-haiku-5-5',
      usage: {
        input: 4,
        output: 73,
        cache_read: 30345,
        cache_write: 6777,
        requests: 2,
        cost_usd: 0.0016957500000000004,
      },
    });
    expect(ofKind(events, 'result')[0]).toEqual({ kind: 'result', ok: true, summary: 'pineapple' });
    // An allowed rate_limit_event is not a limit.
    expect(ofKind(events, 'limit')).toEqual([]);
  });

  it('resume: same session id, usage of this turn only (not the cumulative session cost)', () => {
    const events = parseAll(fixture('resume'));
    expect(ofKind(events, 'session')).toEqual([
      {
        kind: 'session',
        sessionId: 'ab830ce3-7e86-4471-be18-43d09b9670d5',
        commands: ['deep-research', 'design', 'design-sync'],
      },
    ]);
    expect(ofKind(events, 'text')).toEqual([{ kind: 'text', text: 'PINEAPPLE' }]);
    const [usage] = ofKind(events, 'usage');
    expect(usage!.usage).toMatchObject({ input: 2, output: 10, requests: 1, cost_usd: 0.00026876 });
    expect(ofKind(events, 'result')).toEqual([{ kind: 'result', ok: true, summary: 'PINEAPPLE' }]);
  });
});

describe('ClaudeCodeAdapter.parse (context compaction, task VM-77)', () => {
  it('maps the compacting status and compact_boundary (auto and manual) to compaction events', () => {
    const events = parseAll(fixture('compaction'));
    expect(events.map((e) => e.kind).filter((k) => k !== 'context' && k !== 'usage_live')).toEqual([
      'session',
      'text',
      'usage',
      'result',
      'compacting',
      'compaction',
      'text',
      'usage',
      'result',
      'compacting',
      'compaction',
      'usage',
      'result',
    ]);
    expect(ofKind(events, 'compaction')).toEqual([
      { kind: 'compaction', trigger: 'auto', preTokens: 149210 },
      { kind: 'compaction', trigger: 'manual', preTokens: 41877 },
    ]);
  });

  it('tolerates a boundary without metadata and ignores other statuses', () => {
    const a = new ClaudeCodeAdapter();
    expect(a.parse(JSON.stringify({ type: 'system', subtype: 'compact_boundary' }))).toEqual([
      { kind: 'compaction', trigger: 'auto' },
    ]);
    expect(a.parse(JSON.stringify({ type: 'system', subtype: 'status', status: null }))).toEqual([]);
    expect(a.parse(JSON.stringify({ type: 'system', subtype: 'hook_response' }))).toEqual([]);
  });
});

describe('ClaudeCodeAdapter.parse (limits)', () => {
  it('usage limit: structured from rate_limit_event and the error message, with the reset time', () => {
    const events = parseAll(fixture('usage-limit'));
    const limits = ofKind(events, 'limit');
    expect(limits.length).toBeGreaterThanOrEqual(1);
    expect(limits.every((l) => l.reason === 'usage')).toBe(true);
    // rate_limit_event resetsAt 1795609800 = 2026-11-25T12:30:00Z (structured wins over the text).
    expect(limits[0]).toMatchObject({ resetAt: new Date(1795609800 * 1000).toISOString() });
    // The assistant error message gives the wall-clock reset: 3:30pm UTC after 10:00Z.
    expect(limits[1]).toMatchObject({ resetAt: '2026-11-25T15:30:00.000Z' });
    expect(ofKind(events, 'text')).toEqual([]);
    expect(ofKind(events, 'result')).toEqual([
      { kind: 'result', ok: false, summary: "You've hit your session limit · resets 3:30pm (UTC)" },
    ]);
  });

  it("Claude's 5-hour wording without a rate_limit_event: a usage limit with the reset from the text (VM-1795)", () => {
    const events = parseAll(fixture('five-hour-limit'));
    const limits = ofKind(events, 'limit');
    expect(limits.length).toBeGreaterThanOrEqual(1);
    // 7pm UTC after the adapter's clock (10:00Z), not the +1 h fallback.
    for (const l of limits) expect(l).toMatchObject({ reason: 'usage', resetAt: '2026-11-25T19:00:00.000Z' });
  });

  it('credit exhaustion is a credits limit without reset', () => {
    const limits = ofKind(parseAll(fixture('credits')), 'limit');
    expect(limits.length).toBeGreaterThanOrEqual(1);
    for (const l of limits) {
      expect(l.reason).toBe('credits');
      expect(l.resetAt).toBeUndefined();
    }
  });

  it("never matches the agent's own prose about limits in a successful run", () => {
    const events = parseAll(fixture('limit-in-prose'));
    expect(ofKind(events, 'limit')).toEqual([]);
    expect(ofKind(events, 'error')).toEqual([]);
    expect(ofKind(events, 'result')[0]).toMatchObject({ ok: true });
    expect(ofKind(events, 'text')[0]!.text).toContain('session limit');
  });

  it('error results and other API errors become error events; junk lines are ignored', () => {
    const ev = adapter.parse(
      JSON.stringify({
        type: 'result',
        subtype: 'error_max_turns',
        is_error: true,
        num_turns: 30,
        errors: ['max turns'],
      }),
    );
    expect(ev).toEqual([
      { kind: 'error', message: 'max turns' },
      { kind: 'result', ok: false },
    ]);
    const auth = adapter.parse(
      JSON.stringify({
        type: 'assistant',
        error: 'authentication_failed',
        message: { content: [{ type: 'text', text: 'Invalid API key · Please run /login' }] },
      }),
    );
    expect(auth).toEqual([
      { kind: 'error', message: 'authentication_failed: Invalid API key · Please run /login', reason: 'auth' },
    ]);
    const expired = adapter.parse(
      JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'OAuth token has expired' }),
    );
    expect(expired[0]).toEqual({ kind: 'error', message: 'OAuth token has expired', reason: 'auth' });
    for (const junk of ['', 'not json', '{broken', '[1,2]', '{"type":"stream_event"}', '{"type":"user"}']) {
      expect(adapter.parse(junk)).toEqual([]);
    }
  });
});

describe('limitFromText', () => {
  const now = new Date('2026-12-10T16:00:00.000Z');
  // Claude Code's limit wordings, the current `5-hour` one included (VM-1795: it fell back to +1 h).
  it.each([
    ["You've hit your 5-hour limit · resets 7pm (UTC)", '2026-12-10T19:00:00.000Z'],
    ["You've hit your session limit · resets 7pm (UTC)", '2026-12-10T19:00:00.000Z'],
    ["You've hit your weekly limit · resets Dec 13, 9am (UTC)", '2026-12-13T09:00:00.000Z'],
    ["You've hit your Opus limit · resets 7pm (UTC)", '2026-12-10T19:00:00.000Z'],
    ["You've hit your limit · resets 7pm (UTC)", '2026-12-10T19:00:00.000Z'],
    ["You've reached your Opus 5 limit · resets 7pm (UTC)", '2026-12-10T19:00:00.000Z'],
  ])('%s → usage until %s', (text, resetAt) => {
    expect(limitFromText(text, now)).toEqual({ reason: 'usage', resetAt });
  });
  // Short throttles (VM-2334): the named wait (at least a minute), else five minutes; never the default hour.
  it.each([
    ['API Error: Server is temporarily limiting requests (not your usage limit)', 5 * 60_000],
    ['API Error: Request rejected (429) · this may be a temporary capacity issue', 5 * 60_000],
    ['exceeded retry limit, last status: 429 Too Many Requests, request id: abc', 5 * 60_000],
    ['Rate limit reached for gpt-5.1 on tokens per min (TPM): Limit 30000. Please try again in 11.054s.', 60_000],
    ['Rate limit reached for gpt-5.1 on requests per min (RPM): Limit 3. Please try again in 1m30.5s.', 90_500],
    ['Rate limit reached for gpt-5.1 on requests per day (RPD): Limit 9. Please try again in 2h24m0s.', 8_640_000],
  ])('throttle: %s', (text, ms) => {
    expect(limitFromText(text, now)).toEqual({
      reason: 'usage',
      resetAt: new Date(now.getTime() + ms).toISOString(),
    });
    expect(isShortThrottle(text, now)).toBe(ms < 15 * 60_000);
  });
  it('a plan limit in a 429 stays a plan limit; a 429 of something else is no limit', () => {
    const plan = "API Error: Request rejected (429) · You've hit your weekly limit";
    expect(limitFromText(plan, now)).toEqual({ reason: 'usage' });
    expect(isShortThrottle(plan, now)).toBe(false);
    expect(limitFromText('MCP server docs failed to start: HTTP 429 Too Many Requests', now)).toBeNull();
  });
  it('is no limit for other errors', () => {
    expect(limitFromText('You have hit the wall: build failed', now)).toBeNull();
  });
});

describe('resetFromText', () => {
  const now = new Date('2026-11-25T10:00:00Z'); // a Wednesday
  it.each([
    ['Claude AI usage limit reached|1795609800', '2026-11-25T12:30:00.000Z'],
    ["You've hit your session limit · resets 3:30pm", '2026-11-25T15:30:00.000Z'],
    ['resets 9am (UTC)', '2026-11-26T09:00:00.000Z'],
    ['resets at 3pm (Europe/Lisbon)', '2026-11-25T15:00:00.000Z'],
    ['resets 3pm (America/New_York)', '2026-11-25T20:00:00.000Z'],
    ['weekly limit · resets Mon 12:00am', '2026-11-30T00:00:00.000Z'],
    ['resets 14:05', '2026-11-25T14:05:00.000Z'],
    ['resets 3pm (Not/AZone)', '2026-11-25T15:00:00.000Z'],
    // Weekly limits days away carry a date (VM-738); without it the account fell back to +1 h.
    ["You've hit your weekly limit · resets Nov 29, 9am (UTC)", '2026-11-29T09:00:00.000Z'],
    ['weekly limit · resets Dec 6 at 9:00am (Europe/Lisbon)', '2026-12-06T09:00:00.000Z'],
    ['resets Nov 29, 9am (America/New_York)', '2026-11-29T14:00:00.000Z'],
    ['resets Jan 2, 9am', '2027-01-02T09:00:00.000Z'],
  ])('%s → %s', (text, iso) => {
    expect(resetFromText(text, now)).toBe(iso);
  });
  it.each([
    ['try again at 3:05 PM', '2026-11-25T15:05:00.000Z'],
    ['or try again in 2 hours 15 minutes.', '2026-11-25T12:15:00.000Z'],
    ['try again in 1 day, 3 hours and 5 minutes', '2026-11-26T13:05:00.000Z'],
    ['or try again at Dec 6th, 2026 9:00 AM.', '2026-12-06T09:00:00.000Z'],
    ['try again at Nov 28th, 2026 3:45 PM', '2026-11-28T15:45:00.000Z'],
    ['Please try again in 11.054s. Visit', '2026-11-25T10:00:11.054Z'],
    ['Please try again in 6m0s.', '2026-11-25T10:06:00.000Z'],
    ['Please try again in 500ms.', '2026-11-25T10:00:00.500Z'],
    ['try again in 1.5 seconds', '2026-11-25T10:00:01.500Z'],
  ])('codex: %s → %s', (text, iso) => {
    expect(resetFromText(text, now)).toBe(iso);
  });
  it.each(['usage limit reached', 'resets 3', 'resets 13pm', 'resets 25:00', 'resets Dec 40, 9am'])(
    '%s → undefined',
    (text) => {
      expect(resetFromText(text, now)).toBeUndefined();
    },
  );
});

describe('ClaudeCodeAdapter.parse (background tasks and wake-ups, task VM-240)', () => {
  it('Monitor (VM-387): task id from "Monitor started", events are progress, the end and the expiry complete it', () => {
    const bg = ofKind(parseAll(fixture('monitor')), 'background_task');
    expect(bg.map((e) => [e.id, e.status, e.taskId])).toEqual([
      ['toolu_01Mexit', 'started', undefined],
      ['toolu_02Mexp', 'started', undefined],
      ['toolu_01Mexit', 'running', 'bvyu944oz'],
      ['toolu_02Mexp', 'running', 'bauu7oujl'],
      ['bvyu944oz', 'running', 'bvyu944oz'],
      ['bauu7oujl', 'running', 'bauu7oujl'],
      ['bvyu944oz', 'running', 'bvyu944oz'],
      ['toolu_01Mexit', 'completed', 'bvyu944oz'],
      ['bauu7oujl', 'completed', 'bauu7oujl'],
    ]);
    expect(bg[4]).toMatchObject({ summary: 'Monitor event: "build steps (exits)"' });
    expect(bg[7]).toMatchObject({ summary: 'Monitor "build steps (exits)" stream ended' });
    expect(bg.at(-1)?.summary).toMatch(/^\[Monitor expired after 4s/);
  });

  it('a background Bash call: started, running with task id and output file, failed with the exit code', () => {
    const events = parseAll(fixture('background'));
    const bg = ofKind(events, 'background_task');
    expect(bg).toEqual([
      {
        kind: 'background_task',
        id: 'toolu_01Gate',
        status: 'started',
        tool: 'Bash',
        description: 'Run the full quality gate',
        command: 'scripts/gate.sh > /tmp/gate.log 2>&1',
      },
      {
        kind: 'background_task',
        id: 'toolu_01Gate',
        status: 'running',
        taskId: 'bzr7ncchj',
        outputPath: expect.stringMatching(/\/tasks\/bzr7ncchj\.output$/),
      },
      {
        kind: 'background_task',
        id: 'toolu_01Gate',
        status: 'failed',
        taskId: 'bzr7ncchj',
        outputPath: expect.stringMatching(/\/tasks\/bzr7ncchj\.output$/),
        exitCode: 1,
        summary: 'Background command "scripts/gate.sh > /tmp/gate.log 2>&1" completed (exit code 1)',
      },
    ]);
    // The wake-up, and the order around the turns: the notification starts the next turn.
    expect(ofKind(events, 'wakeup_scheduled')).toEqual([
      { kind: 'wakeup_scheduled', delaySeconds: 1500, reason: 'waiting for the full gate' },
    ]);
    expect(events.map((e) => e.kind).filter((k) => !['context', 'usage', 'usage_live', 'session'].includes(k))).toEqual(
      [
        'tool',
        'background_task',
        'background_task',
        'tool',
        'wakeup_scheduled',
        'text',
        'result',
        'background_task',
        'text',
        'result',
      ],
    );
  });

  it('a foreground Bash call moved to the background after its timeout starts a job with its command (VM-966)', () => {
    const command = 'until ! pgrep -f "tsc -b tsconfig.json" >/dev/null; do sleep 3; done';
    const events = parseAll([
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'tool_use', id: 'toolu_M', name: 'Bash', input: { command, description: 'wait', timeout: 400000 } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_M',
              content:
                'Command did not complete within its 400s timeout and was moved to the background (ID: b9x2). Output is ' +
                'being written to: /tmp/claude-1/tasks/b9x2.output. You will be notified when it completes.',
            },
          ],
        },
      }),
    ]);
    expect(ofKind(events, 'background_task')).toEqual([
      {
        kind: 'background_task',
        id: 'toolu_M',
        status: 'running',
        taskId: 'b9x2',
        tool: 'Bash',
        description: 'wait',
        command,
        outputPath: '/tmp/claude-1/tasks/b9x2.output',
      },
    ]);
  });

  it('completed with exit 0, killed, a notification in any message type; never from the agent text; cancel and Monitor', () => {
    const note = (status: string, summary: string) =>
      `<task-notification>\n<task-id>t1</task-id>\n<tool-use-id>toolu_X</tool-use-id>\n<status>${status}</status>\n<summary>${summary}</summary>\n</task-notification>`;
    expect(
      adapter.parse(
        JSON.stringify({ type: 'system', subtype: 'queued_command', prompt: note('completed', 'done (exit code 0)') }),
      ),
    ).toEqual([
      {
        kind: 'background_task',
        id: 'toolu_X',
        status: 'completed',
        taskId: 't1',
        exitCode: 0,
        summary: 'done (exit code 0)',
      },
    ]);
    expect(
      adapter.parse(JSON.stringify({ type: 'user', message: { role: 'user', content: note('killed', 'stopped') } })),
    ).toEqual([{ kind: 'background_task', id: 'toolu_X', status: 'killed', taskId: 't1', summary: 'stopped' }]);
    const assistant = {
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: note('completed', 'quoted by the agent') }] },
    };
    expect(ofKind(adapter.parse(JSON.stringify(assistant)), 'background_task')).toEqual([]);
    const call = (name: string, input: unknown) =>
      adapter.parse(
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_Y', name, input }] },
        }),
      );
    expect(ofKind(call('ScheduleWakeup', { stop: true }), 'wakeup_scheduled')).toEqual([
      { kind: 'wakeup_scheduled', delaySeconds: null },
    ]);
    expect(ofKind(call('Monitor', { command: 'tail -f log', description: 'watch' }), 'background_task')).toEqual([
      {
        kind: 'background_task',
        id: 'toolu_Y',
        status: 'started',
        tool: 'Monitor',
        description: 'watch',
        command: 'tail -f log',
      },
    ]);
    // A foreground Bash call is no background task.
    expect(ofKind(call('Bash', { command: 'ls' }), 'background_task')).toEqual([]);
  });

  it("the CLI's task_started (backgrounded) and task_notification system events are a subagent job (VM-1501)", () => {
    const sys = (ev: object) => adapter.parse(JSON.stringify({ type: 'system', ...ev }));
    const started = {
      subtype: 'task_started',
      task_id: 'a1',
      tool_use_id: 'toolu_A',
      description: 'inventory',
      subagent_type: 'general-purpose',
      task_type: 'local_agent',
    };
    expect(sys({ ...started, is_backgrounded: true })).toEqual([
      {
        kind: 'background_task',
        id: 'toolu_A',
        status: 'started',
        tool: 'Agent',
        taskId: 'a1',
        description: 'inventory',
      },
    ]);
    // A foreground subagent ends with its tool call's result: no job.
    expect(sys({ ...started, is_backgrounded: false })).toEqual([]);
    expect(sys(started)).toEqual([]);
    const note = {
      subtype: 'task_notification',
      task_id: 'a1',
      tool_use_id: 'toolu_A',
      output_file: '',
      summary: 'ok',
    };
    expect(sys({ ...note, status: 'completed' })).toEqual([
      { kind: 'background_task', id: 'toolu_A', status: 'completed', taskId: 'a1', summary: 'ok' },
    ]);
    expect(ofKind(sys({ ...note, status: 'failed' }), 'background_task')[0]!.status).toBe('failed');
    expect(ofKind(sys({ ...note, status: 'stopped' }), 'background_task')[0]!.status).toBe('killed');
    expect(sys({ ...note, status: 'running' })).toEqual([]);
    expect(sys({ subtype: 'task_progress', task_id: 'a1', tool_use_id: 'toolu_A' })).toEqual([]);
  });
});

describe('resume of a lost conversation (task VM-252)', () => {
  it('the recorded "No conversation found" result maps to resume_not_found; other errors keep their reason', () => {
    const events = parseAll(fixture('resume-not-found'));
    expect(events.filter((e) => e.kind === 'error')).toEqual([
      {
        kind: 'error',
        message: 'No conversation found with session ID: 00000000-0000-4000-8000-000000000000',
        reason: 'resume_not_found',
      },
    ]);
    expect(events.at(-1)).toEqual({ kind: 'result', ok: false });
    const other = adapter.parse(
      JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['Tool crashed'] }),
    );
    expect(other.find((e) => e.kind === 'error')).toEqual({ kind: 'error', message: 'Tool crashed' });
  });
});

describe('a turn ended mid tool use (VM-1774)', () => {
  it('the ede_diagnostic error result is an interrupted error, the earlier ok result and wake-up parse as before', () => {
    const events = parseAll(fixture('interrupted'));
    expect(ofKind(events, 'result').map((r) => r.ok)).toEqual([true, false]);
    expect(ofKind(events, 'error')).toEqual([
      {
        kind: 'error',
        message: '[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use',
        reason: 'interrupted',
      },
    ]);
    expect(ofKind(events, 'background_task').map((b) => b.status)).toEqual(['started', 'completed']);
  });

  it('only stop_reason=tool_use counts as interrupted', () => {
    const other = adapter.parse(
      JSON.stringify({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['[ede_diagnostic] result_type=assistant last_content_type=text stop_reason=end_turn'],
      }),
    );
    expect(ofKind(other, 'error')[0]).not.toHaveProperty('reason');
  });
});
