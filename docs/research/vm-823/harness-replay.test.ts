// VM-823 research: replays transcripts recorded against local fake providers (fake-anthropic.mjs, fake-openai.mjs;
// no real provider was called) through VibeMachine's adapter code. Not part of `pnpm test`:
//   pnpm vitest run --config docs/research/vm-823/vitest.config.mts
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { checkConformance, ClaudeCodeAdapter } from '../../../packages/agent-adapters/src/index.js';
import type { AgentEvent } from '../../../packages/shared/src/index.js';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8').split('\n').filter(Boolean);

describe('Claude Code against an Anthropic-compatible backend (Ollama /v1/messages shape)', () => {
  const claude = new ClaudeCodeAdapter({ now: () => new Date('2026-12-06T06:00:00Z') });

  it('the existing adapter parses a non-Anthropic model run: session, tool, usage, result', () => {
    const lines = fixture('claude-code-anthropic-compat.jsonl');
    const events = lines.flatMap((l) => claude.parse(l));
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('session');
    expect(events.find((e) => e.kind === 'tool')).toMatchObject({ name: 'Bash' });
    expect(events.find((e) => e.kind === 'result')).toMatchObject({ ok: true });
    const usage = events.filter((e): e is Extract<AgentEvent, { kind: 'usage' }> => e.kind === 'usage');
    expect(usage.at(-1)?.model).toBe('qwen3-coder:30b');
    // Claude Code prices unknown models with its default table (`costBasis: unknown`) and reports a 1M context window:
    // both are wrong for a local model, so the integration must override cost and context window.
    console.log('usage events', JSON.stringify(usage));
    console.log('context events', JSON.stringify(events.filter((e) => e.kind === 'context')));
    const report = checkConformance('claude', lines);
    console.log('conformance drift', JSON.stringify(report.drift));
  });

  it('a 429 from the backend becomes a usage limit (no reset time: Retry-After is not surfaced)', () => {
    const events = fixture('claude-code-anthropic-compat-429.jsonl').flatMap((l) => claude.parse(l));
    const limit = events.find((e) => e.kind === 'limit');
    console.log('429 events', JSON.stringify(events.filter((e) => e.kind !== 'text')));
    expect(limit).toMatchObject({ kind: 'limit', reason: 'usage' });
  });
});

/**
 * Prototype parser for `opencode run --format json` 2.4.5 (shape recorded in fixtures/opencode-run*.jsonl): what an
 * `OpencodeAdapter.parse` would map to the ProviderAdapter events. A sketch for the proposal, not production code.
 */
function parseOpencode(line: string): AgentEvent[] {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- research sketch over untyped CLI JSON lines
  const ev = JSON.parse(line) as Record<string, any>;
  const out: AgentEvent[] = [];
  switch (ev.type) {
    case 'step_start':
      out.push({ kind: 'session', sessionId: ev.sessionID });
      break;
    case 'tool_use':
      out.push({ kind: 'tool', name: ev.part.tool, input: ev.part.state?.input });
      break;
    case 'text':
      out.push({ kind: 'text', text: ev.part.text });
      break;
    case 'step_finish': {
      const t = ev.part.tokens ?? {};
      out.push({
        kind: 'usage',
        model: 'unknown', // not in the event: the adapter knows it from the spec
        usage: {
          input: t.input ?? 0,
          output: t.output ?? 0,
          cache_read: t.cache?.read ?? 0,
          cache_write: t.cache?.write ?? 0,
          reasoning: t.reasoning ?? 0,
          requests: 1,
          cost_usd: ev.part.cost ?? 0,
        },
      });
      if (ev.part.reason === 'stop') out.push({ kind: 'result', ok: true });
      break;
    }
    case 'retry':
      // opencode keeps retrying by itself (nextRetryAt); the adapter reports the limit and the node stops the CLI.
      if (ev.error?.type === 'provider.rate-limit' || ev.error?.status === 429) {
        out.push({
          kind: 'limit',
          message: ev.error.message,
          reason: 'usage',
          ...(ev.error.retryAfterMs ? { resetAt: new Date(ev.timestamp + ev.error.retryAfterMs).toISOString() } : {}),
        });
      }
      break;
  }
  return out;
}

describe('opencode run --format json (2.4.5) against an OpenAI-compatible fake', () => {
  it('maps to session, tool, text, usage and result', () => {
    const events = fixture('opencode-run.jsonl').flatMap(parseOpencode);
    expect(events.map((e) => e.kind)).toEqual(['session', 'tool', 'usage', 'session', 'text', 'usage', 'result']);
    expect(events[1]).toMatchObject({ kind: 'tool', name: 'shell', input: { command: 'echo hello > hi.txt' } });
  });

  it('resume by session id keeps the session and the history (6 messages sent on the resumed turn)', () => {
    const first = fixture('opencode-run.jsonl').map((l) => JSON.parse(l).sessionID);
    const resumed = fixture('opencode-run-resume.jsonl').map((l) => JSON.parse(l).sessionID);
    expect(new Set([...first, ...resumed]).size).toBe(1);
    const requests = fixture('opencode-requests-resume.jsonl').map((l) => JSON.parse(l));
    expect(requests[0].n_messages).toBe(6);
  });

  it('a 429 shows up as a retry event with the provider error and retryAfterMs', () => {
    const events = fixture('opencode-run-429.jsonl').flatMap(parseOpencode);
    expect(events.find((e) => e.kind === 'limit')).toMatchObject({
      kind: 'limit',
      reason: 'usage',
      resetAt: expect.any(String),
    });
  });
});
