// Codex adapter (task 38) against the recorded and synthetic fixtures (test/fixtures/codex/README.md).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEvent } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { CodexAdapter } from './codex.js';

const fixture = (name: string) =>
  readFileSync(join(import.meta.dirname, '..', 'test', 'fixtures', 'codex', `${name}.jsonl`), 'utf8').split('\n');
const NOW = new Date('2026-11-25T10:00:00Z');
const adapter = new CodexAdapter({ now: () => NOW });
const parseAll = (lines: string[]) => lines.flatMap((l) => adapter.parse(l));
const ofKind = <K extends AgentEvent['kind']>(events: AgentEvent[], kind: K) =>
  events.filter((e): e is Extract<AgentEvent, { kind: K }> => e.kind === kind);

describe('CodexAdapter.command', () => {
  it('runs codex exec --json with model, reasoning effort, cwd, no nested sandbox and the prompt on stdin', () => {
    const cmd = adapter.command({
      runId: 'R',
      prompt: 'Do it',
      model: 'gpt-5.5',
      effort: 'low',
      cwd: '/ws',
      env: { A: '1' },
    });
    expect(cmd.argv).toEqual([
      'codex',
      'exec',
      '--json',
      '--dangerously-bypass-approvals-and-sandbox',
      '--skip-git-repo-check',
      '-m',
      'gpt-5.5',
      '-c',
      'model_reasoning_effort="low"',
      '--color',
      'never',
      '-C',
      '/ws',
      '-',
    ]);
    expect(cmd.env).toEqual({ A: '1' });
    expect(cmd.stdin).toBe('Do it');
  });

  it('resumes by thread id; MCP servers as -c overrides; validates effort and refuses a config file', () => {
    const cmd = adapter.command({
      runId: 'R',
      prompt: 'again',
      model: 'gpt-5.5',
      effort: 'high',
      cwd: '/ws',
      resumeSessionId: 'T-1',
      configOverrides: ['mcp_servers.a={ command = "a-mcp", args = [] }'],
    });
    expect(cmd.argv.slice(0, 4)).toEqual(['codex', 'exec', 'resume', '--json']);
    expect(cmd.argv.slice(-4)).toEqual(['-c', 'mcp_servers.a={ command = "a-mcp", args = [] }', 'T-1', '-']);
    expect(cmd.env).toEqual({});
    expect(() => adapter.command({ runId: 'R', prompt: 'p', model: 'm', effort: 'turbo', cwd: '/' })).toThrow(
      /unknown effort/,
    );
    expect(() =>
      adapter.command({ runId: 'R', prompt: 'p', model: 'm', effort: 'low', cwd: '/', mcpConfigPath: '/x/mcp.json' }),
    ).toThrow(/configOverrides/);
  });
});

describe('CodexAdapter images (task 537)', () => {
  it('passes attached images as --image <saved path> before the other flags, also on resume', () => {
    const images = [
      { mediaType: 'image/png', data: 'x', path: '/ws/attachments/2026-11-29/a.png' },
      { mediaType: 'image/jpeg', data: 'y', path: '/ws/attachments/2026-11-29/b.jpg' },
    ];
    const fresh = adapter.command({ runId: 'R', prompt: 'p', model: 'm', effort: 'low', cwd: '/ws', images });
    expect(fresh.argv.slice(0, 7)).toEqual([
      'codex',
      'exec',
      '--image',
      '/ws/attachments/2026-11-29/a.png',
      '--image',
      '/ws/attachments/2026-11-29/b.jpg',
      '--json',
    ]);
    const resumed = adapter.command({
      runId: 'R',
      prompt: 'p',
      model: 'm',
      effort: 'low',
      cwd: '/ws',
      resumeSessionId: 'T-1',
      images: images.slice(0, 1),
    });
    expect(resumed.argv.slice(0, 6)).toEqual([
      'codex',
      'exec',
      'resume',
      '--image',
      '/ws/attachments/2026-11-29/a.png',
      '--json',
    ]);
    expect(resumed.argv.slice(-2)).toEqual(['T-1', '-']);
  });
});

describe('CodexAdapter effort levels (codex-cli 0.172)', () => {
  it('passes none…ultra through and maps the refused `minimal` to `none`', () => {
    const effortArg = (effort: string) =>
      new CodexAdapter()
        .command({ runId: 'R', prompt: 'p', model: 'm', effort, cwd: '/' })
        .argv.find((a) => a.startsWith('model_reasoning_effort='));
    for (const e of ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']) {
      expect(effortArg(e)).toBe(`model_reasoning_effort="${e}"`);
    }
    expect(effortArg('minimal')).toBe('model_reasoning_effort="none"');
  });
});

describe('CodexAdapter.parse', () => {
  it('recorded real run (codex-cli 0.172, gpt-6-luna): shell tool call, answer, usage with cache-write field', () => {
    expect(parseAll(fixture('recorded-tool-call'))).toEqual([
      { kind: 'session', sessionId: '01a213c3-68c5-7af1-88d5-b9fc019e06c2' },
      { kind: 'tool', name: 'shell', input: { command: "/usr/bin/bash -lc 'cat note.txt'" } },
      { kind: 'text', text: 'mango' },
      { kind: 'usage', model: '', usage: { input: 3470, output: 41, cache_read: 26368, cache_write: 0, requests: 1 } },
      { kind: 'result', ok: true },
    ]);
  });

  it('recorded real resume keeps the thread id and answers from the earlier turn', () => {
    const events = parseAll(fixture('recorded-resume'));
    expect(ofKind(events, 'session')).toEqual([{ kind: 'session', sessionId: '01a213c3-68c5-7af1-88d5-b9fc019e06c2' }]);
    expect(ofKind(events, 'text')).toEqual([{ kind: 'text', text: 'MANGO' }]);
    expect(ofKind(events, 'result')).toEqual([{ kind: 'result', ok: true }]);
  });

  it('splits cache writes out of the input count', () => {
    const line = JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1000, cached_input_tokens: 600, cache_write_input_tokens: 300, output_tokens: 5 },
    });
    expect(ofKind(parseAll([line]), 'usage')).toEqual([
      { kind: 'usage', model: '', usage: { input: 100, output: 5, cache_read: 600, cache_write: 300, requests: 1 } },
    ]);
  });

  it('normal run: session, tool calls (shell, MCP, file change), text, usage (cached apart), result', () => {
    const events = parseAll(fixture('tool-call'));
    expect(events).toEqual([
      { kind: 'session', sessionId: '019a8c3e-5b21-7f40-9c11-2d3e4f5a6b70' },
      { kind: 'tool', name: 'shell', input: { command: "bash -lc 'cat note.txt'" } },
      { kind: 'tool', name: 'mcp__playwright__browser_navigate', input: { url: 'http://localhost:3000' } },
      { kind: 'tool', name: 'apply_patch', input: { changes: [{ path: '/workspace/answer.txt', kind: 'add' }] } },
      { kind: 'text', text: 'mango' },
      {
        kind: 'usage',
        model: '',
        usage: { input: 2306, output: 187, cache_read: 11904, cache_write: 0, requests: 1, reasoning: 64 },
      },
      { kind: 'result', ok: true },
    ]);
  });

  it('resume keeps the thread id', () => {
    const events = parseAll(fixture('resume'));
    expect(ofKind(events, 'session')).toEqual([{ kind: 'session', sessionId: '019a8c3e-5b21-7f40-9c11-2d3e4f5a6b70' }]);
    expect(ofKind(events, 'text')).toEqual([{ kind: 'text', text: 'MANGO' }]);
  });

  it('usage limit from the error text with a relative reset time; the turn fails', () => {
    const events = parseAll(fixture('usage-limit'));
    const limits = ofKind(events, 'limit');
    expect(limits.length).toBeGreaterThanOrEqual(1);
    for (const l of limits) expect(l).toMatchObject({ reason: 'usage', resetAt: '2026-11-25T12:15:00.000Z' });
    expect(ofKind(events, 'result')[0]).toMatchObject({ ok: false });
  });

  it("never matches the agent's own prose about limits", () => {
    const events = parseAll(fixture('limit-in-prose'));
    expect(ofKind(events, 'limit')).toEqual([]);
    expect(ofKind(events, 'result')).toEqual([{ kind: 'result', ok: true }]);
  });

  it('recorded auth failure: transient reconnects dropped, one error, failed result', () => {
    const events = parseAll(fixture('auth-failed'));
    expect(events.map((e) => e.kind)).toEqual(['session', 'error', 'error', 'result']);
    expect(ofKind(events, 'error')[0]!.message).toMatch(/refresh token was already used/);
    // A burnt login is an auth failure (account → invalid, task 41), unlike the transient reconnect lines.
    expect(ofKind(events, 'error').map((e) => e.reason)).toEqual(['auth', 'auth']);
    expect(ofKind(events, 'result')[0]).toMatchObject({ ok: false });
  });

  it('recorded 401 without a usable login (task 293): the final error is an auth failure, reconnects are not', () => {
    const events = parseAll(fixture('recorded-401'));
    expect(events.map((e) => e.kind)).toEqual(['session', 'error', 'error', 'result']);
    expect(ofKind(events, 'error').map((e) => e.reason)).toEqual(['auth', 'auth']);
    expect(ofKind(events, 'error')[0]!.message).toMatch(/^unexpected status 401 Unauthorized/);
    expect(ofKind(events, 'result')[0]).toMatchObject({ ok: false });
    // A 401 in the agent's own text is not a login failure.
    const prose = adapter.parse(
      JSON.stringify({
        type: 'item.completed',
        item: { type: 'agent_message', text: 'The API answered 401 Unauthorized, so I added the header.' },
      }),
    );
    expect(prose).toEqual([{ kind: 'text', text: 'The API answered 401 Unauthorized, so I added the header.' }]);
  });

  it('credit/quota errors are credits limits; junk is ignored', () => {
    expect(
      adapter.parse(
        JSON.stringify({
          type: 'error',
          message: 'You exceeded your current quota, please check your plan and billing details.',
        }),
      ),
    ).toEqual([
      {
        kind: 'limit',
        reason: 'credits',
        message: 'You exceeded your current quota, please check your plan and billing details.',
      },
    ]);
    for (const junk of ['', 'WARN something', '{', '{"type":"item.updated","item":{"type":"todo_list"}}']) {
      expect(adapter.parse(junk)).toEqual([]);
    }
  });
});

describe('resume of a lost thread (task VM-252)', () => {
  it('the recorded "no rollout found" stderr line maps to resume_not_found; other plain lines stay ignored', () => {
    // Not JSON (stderr), so not a .jsonl fixture: the conformance check reads only those.
    const lines = readFileSync(
      join(import.meta.dirname, '..', 'test', 'fixtures', 'codex', 'resume-not-found.txt'),
      'utf8',
    ).split('\n');
    expect(parseAll(lines)).toEqual([
      {
        kind: 'error',
        message:
          'Error: thread/resume: thread/resume failed: no rollout found for thread id 00000000-0000-4000-8000-000000000000 (code -32600)',
        reason: 'resume_not_found',
      },
    ]);
    expect(adapter.parse('Error: something else failed')).toEqual([]);
  });
});
