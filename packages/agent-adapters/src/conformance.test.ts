// Format-drift conformance (task 217, SPEC §17.31): the committed fixtures (recorded real sessions and synthetic ones
// in the recorded shapes) must match the mock's output schema — a re-recorded fixture with drift fails here — and a
// simulated schema change of the real output is reported as drift.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkConformance, formatDrift } from './conformance.js';
import { HARNESSES } from './index.js';

const FIXTURES = join(import.meta.dirname, '..', 'test', 'fixtures');
const fixtures = (provider: string) =>
  readdirSync(join(FIXTURES, provider))
    .filter((f) => f.endsWith('.jsonl'))
    .sort();
const fixture = (provider: string, name: string) => readFileSync(join(FIXTURES, provider, name), 'utf8');

/** Applies `edit` to the first event of `type` in a fixture (the simulated new CLI version). */
function mutate(text: string, type: string, edit: (ev: Record<string, unknown>) => void): string {
  let done = false;
  return text
    .split('\n')
    .map((line) => {
      if (done || !line.trim()) return line;
      const ev = JSON.parse(line) as Record<string, unknown>;
      if (ev.type !== type) return line;
      done = true;
      edit(ev);
      return JSON.stringify(ev);
    })
    .join('\n');
}

describe('committed fixtures conform to the mock output schema', () => {
  for (const provider of HARNESSES) {
    for (const name of fixtures(provider)) {
      it(`${provider}/${name}`, () => {
        const report = checkConformance(provider, fixture(provider, name));
        expect(formatDrift(report.drift)).toEqual([]);
        expect(report.ok).toBe(true);
        expect(report.events).toBeGreaterThan(0);
      });
    }
  }
});

describe('checkConformance: drift', () => {
  it('a renamed field of Claude tool calls is a missing field', () => {
    const text = mutate(fixture('claude', 'tool-call.jsonl'), 'assistant', (ev) => {
      const block = (ev.message as { content: Record<string, unknown>[] }).content[0]!;
      block.tool_name = block.name;
      delete block.name;
    });
    const report = checkConformance('claude', text);
    expect(report.ok).toBe(false);
    expect(report.drift).toEqual([
      {
        kind: 'missing_field',
        event: 'assistant message.content[][tool_use]',
        path: 'message.content[].name',
        expected: 'string',
        line: 2,
        count: 1,
      },
    ]);
    expect(formatDrift(report.drift)).toEqual([
      'missing message.content[].name (string) in assistant message.content[][tool_use] (line 2)',
    ]);
  });

  it('a retyped usage field of Claude results is a wrong type', () => {
    const text = mutate(fixture('claude', 'resume.jsonl'), 'result', (ev) => {
      ev.num_turns = String(ev.num_turns);
      const usage = ev.model_usage_since_last_result as Record<string, Record<string, unknown>>;
      usage['claude-haiku-5-5']!.outputTokens = '10';
    });
    const report = checkConformance('claude', text);
    expect(report.drift.map((d) => [d.kind, d.path, d.actual])).toEqual([
      ['wrong_type', 'num_turns', 'string'],
      ['wrong_type', 'model_usage_since_last_result{}.outputTokens', 'string'],
    ]);
  });

  it('unknown event types and content variants are drift; other system subtypes are not', () => {
    const lines = fixture('claude', 'limit-in-prose.jsonl').trim().split('\n');
    lines.splice(1, 0, JSON.stringify({ type: 'progress', session_id: 's' }));
    lines.splice(1, 0, JSON.stringify({ type: 'system', subtype: 'hook_response', session_id: 's' }));
    const assistant = JSON.parse(lines.find((l) => l.includes('"assistant"'))!) as {
      message: { content: Record<string, unknown>[] };
    };
    assistant.message.content.push({ type: 'citation', text: 'x' });
    lines.push(JSON.stringify(assistant));
    const report = checkConformance('claude', lines);
    expect(report.drift.map((d) => [d.kind, d.actual])).toEqual([
      ['unknown_event', 'progress'],
      ['unknown_variant', 'citation'],
    ]);
  });

  it('Codex: a renamed usage field, a retyped exit code and a new item type', () => {
    let text = mutate(fixture('codex', 'recorded-tool-call.jsonl'), 'turn.completed', (ev) => {
      const usage = ev.usage as Record<string, unknown>;
      usage.prompt_tokens = usage.input_tokens;
      delete usage.input_tokens;
    });
    text = text.replace('"exit_code":0', '"exit_code":"0"');
    text += `\n${JSON.stringify({ type: 'item.completed', item: { id: 'item_9', type: 'patch_apply', files: [] } })}\n`;
    const report = checkConformance('codex', text);
    expect(formatDrift(report.drift)).toEqual([
      'item.exit_code is string, expected number|null, in item.completed item[command_execution] (line 4)',
      'missing usage.input_tokens (number) in turn.completed (line 6)',
      'unknown item.type "patch_apply" in item.completed item (line 8)',
    ]);
  });

  it('opencode (VM-1153): a renamed token field, a retyped retry delay and a new event type', () => {
    let text = fixture('opencode', 'recorded-tool-call.jsonl');
    text = mutate(text, 'step_finish', (ev) => {
      const tokens = (ev.part as { tokens: Record<string, unknown> }).tokens;
      tokens.prompt = tokens.input;
      delete tokens.input;
    });
    text += `\n${JSON.stringify({ type: 'reasoning', timestamp: 1, sessionID: 's', part: {} })}`;
    const retry = mutate(fixture('opencode', 'recorded-429.jsonl'), 'retry', (ev) => {
      (ev.error as Record<string, unknown>).retryAfterMs = '3600000';
    });
    const report = checkConformance('opencode', `${text}\n${retry}`);
    expect(report.ok).toBe(false);
    expect(formatDrift(report.drift)).toEqual([
      'missing part.tokens.input (number) in step_finish (line 3)',
      'unknown event type "reasoning" (line 8)',
      'error.retryAfterMs is string, expected number, in retry (line 10)',
    ]);
  });

  it('non-JSON lines are ignored like the adapters ignore them; broken JSON objects are malformed', () => {
    const report = checkConformance('codex', [
      'WARNING: could not create PATH aliases',
      '',
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"turn.started"',
    ]);
    expect(report.ignored).toBe(2);
    expect(report.events).toBe(1);
    expect(report.drift.map((d) => d.kind)).toEqual(['malformed']);
  });

  it('repeated issues are counted once with the first line', () => {
    const line = JSON.stringify({ type: 'error' });
    const report = checkConformance('codex', [line, line, line]);
    expect(report.drift).toEqual([
      { kind: 'missing_field', event: 'error', path: 'message', expected: 'string', line: 1, count: 3 },
    ]);
  });
});
