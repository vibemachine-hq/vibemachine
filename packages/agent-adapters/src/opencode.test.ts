// opencode adapter (task VM-1153): command line and env, and the recorded `opencode run --format json` 2.4.5 sessions
// (test/fixtures/opencode, recorded against local fakes) mapped to the normalised events.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentEvent, AgentRunSpec } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { checkConformance } from './conformance.js';
import { HARNESS_OF, harnessOf, OpencodeAdapter, OPENCODE_ENV, openrouterOptions } from './index.js';

const FIXTURES = join(import.meta.dirname, '..', 'test', 'fixtures', 'opencode');
const lines = (name: string) => readFileSync(join(FIXTURES, name), 'utf8').split('\n').filter(Boolean);
const now = () => new Date('2026-12-07T12:00:00Z');
const spec = (over: Partial<AgentRunSpec> = {}): AgentRunSpec => ({
  runId: 'r1',
  prompt: 'Fix the bug.\nIt is in src/a.ts.',
  model: 'gemini-3-pro',
  effort: 'high',
  cwd: '/workspace',
  ...over,
});

describe('OpencodeAdapter command (VM-1153)', () => {
  it('run --standalone --format json --auto with the prompt on stdin and the config in the env', () => {
    const a = new OpencodeAdapter({ modelProvider: 'google', config: { provider: { google: { options: {} } } } });
    const cmd = a.command(spec({ env: { GOOGLE_GENERATIVE_AI_API_KEY: 'k' }, opencodeConfig: { mcp: { x: {} } } }));
    expect(cmd.argv).toEqual([
      'opencode',
      'run',
      '--standalone',
      '--format',
      'json',
      '--auto',
      '--model',
      'google/gemini-3-pro',
      '--title',
      'vibem run r1',
    ]);
    expect(cmd.stdin).toBe('Fix the bug.\nIt is in src/a.ts.');
    expect(cmd.stdinOpen).toBeUndefined();
    expect(cmd.env).toMatchObject({ ...OPENCODE_ENV, GOOGLE_GENERATIVE_AI_API_KEY: 'k' });
    expect(JSON.parse(cmd.env.OPENCODE_CONFIG_CONTENT!)).toEqual({
      autoupdate: false,
      share: 'disabled',
      provider: { google: { options: {} } },
      mcp: { x: {} },
    });
  });

  it('resume with --session, images as --file, models that name their provider pass as is', () => {
    const a = new OpencodeAdapter({ modelProvider: 'openrouter', bin: '/opt/opencode' });
    const cmd = a.command(
      spec({
        model: 'openrouter/qwen/qwen3-coder',
        resumeSessionId: 'ses_1',
        images: [{ mediaType: 'image/png', data: '', path: '/workspace/.vibem/a.png' }],
      }),
    );
    expect(cmd.argv.slice(0, 1)).toEqual(['/opt/opencode']);
    expect(cmd.argv.slice(6)).toEqual([
      '--model',
      'openrouter/qwen/qwen3-coder',
      '--session',
      'ses_1',
      '--file',
      '/workspace/.vibem/a.png',
    ]);
    expect(() => new OpencodeAdapter().command(spec({ model: ' ' }))).toThrow(/model/);
    expect(() => new OpencodeAdapter().command(spec({ mcpConfigPath: '/x.json' }))).toThrow(/opencodeConfig/);
    // The repo's own config, autoupdate and the catalog fetch never apply; the run env cannot switch them back on.
    expect(new OpencodeAdapter().command(spec({ env: { OPENCODE_DISABLE_PROJECT_CONFIG: '0' } })).env).toMatchObject(
      OPENCODE_ENV,
    );
  });

  it('openrouter (VM-1313): vendor/model ids get the openrouter/ prefix and the model is declared to opencode', () => {
    const a = new OpencodeAdapter({ modelProvider: 'openrouter', nestedModelIds: true });
    expect(a.modelOf('anthropic/claude-sonnet-5.5')).toBe('openrouter/anthropic/claude-sonnet-5.5');
    expect(a.modelOf('openrouter/acme/x-1')).toBe('openrouter/acme/x-1');
    const cmd = a.command(
      spec({
        model: 'openrouter/acme/x-1',
        opencodeConfig: { provider: { openrouter: { options: { provider: { data_collection: 'deny' } } } } },
      }),
    );
    expect(cmd.argv).toContain('openrouter/acme/x-1');
    expect(JSON.parse(cmd.env.OPENCODE_CONFIG_CONTENT!).provider).toEqual({
      openrouter: { options: { provider: { data_collection: 'deny' } }, models: { 'acme/x-1': {} } },
    });
    // Other providers are not declared: google's catalog knows its models.
    const g = new OpencodeAdapter({ modelProvider: 'google' }).command(spec());
    expect(JSON.parse(g.env.OPENCODE_CONFIG_CONTENT!).provider).toBeUndefined();
  });

  it('openrouter routing (VM-1314): provider order or preset and data collection under provider.openrouter.options', () => {
    expect(openrouterOptions(undefined)).toEqual({ provider: { data_collection: 'deny' } });
    expect(openrouterOptions({ order: ['anthropic', 'deepinfra/fp8'], data_collection: 'allow' })).toEqual({
      provider: { order: ['anthropic', 'deepinfra/fp8'], data_collection: 'allow' },
    });
    expect(openrouterOptions({ preset: 'coding', data_collection: 'deny' })).toEqual({
      provider: { data_collection: 'deny' },
      preset: 'coding',
    });
    const a = new OpencodeAdapter({ modelProvider: 'openrouter', nestedModelIds: true });
    const cmd = a.command(
      spec({
        model: 'anthropic/claude-sonnet-5.5',
        // A base URL from the run's own config stays beside the routing.
        opencodeConfig: { provider: { openrouter: { options: { baseURL: 'http://127.0.0.1:3107/api/v1' } } } },
        providerOptions: openrouterOptions({ order: ['anthropic'], data_collection: 'deny' }),
      }),
    );
    expect(JSON.parse(cmd.env.OPENCODE_CONFIG_CONTENT!).provider).toEqual({
      openrouter: {
        options: {
          baseURL: 'http://127.0.0.1:3107/api/v1',
          provider: { order: ['anthropic'], data_collection: 'deny' },
        },
        models: { 'anthropic/claude-sonnet-5.5': {} },
      },
    });
    // A provider without nested ids gets its options too, and no model declaration.
    const g = new OpencodeAdapter({ modelProvider: 'google' }).command(spec({ providerOptions: { x: 1 } }));
    expect(JSON.parse(g.env.OPENCODE_CONFIG_CONTENT!).provider).toEqual({ google: { options: { x: 1 } } });
    // What opencode 2.4.5 sent a fake OpenRouter for these options (recorded 2026-12-08): `provider` and `preset` as is.
    const sent = (
      JSON.parse(readFileSync(join(FIXTURES, 'requests-openrouter-routing.json'), 'utf8')) as {
        body: Record<string, unknown>;
      }[]
    ).map((r) => r.body);
    const ordered = openrouterOptions({ order: ['anthropic', 'google-vertex'], data_collection: 'deny' });
    expect(sent[0]).toMatchObject({ provider: ordered.provider });
    expect(sent[0]?.preset).toBeUndefined();
    const preset = openrouterOptions({ preset: 'coding', data_collection: 'allow' });
    expect(sent[1]).toMatchObject({ provider: preset.provider, preset: 'coding' });
    // Empty options change nothing.
    const none = new OpencodeAdapter({ modelProvider: 'google' }).command(spec({ providerOptions: {} }));
    expect(JSON.parse(none.env.OPENCODE_CONFIG_CONTENT!).provider).toBeUndefined();
  });

  it('the recorded openrouter run (VM-1313): tool call, text, and OpenRouter cost per step', () => {
    const a = new OpencodeAdapter({ modelProvider: 'openrouter', nestedModelIds: true, now });
    const events = lines('recorded-openrouter.jsonl').flatMap((l) => a.parse(l));
    expect(events.filter((e) => e.kind === 'tool').map((e) => (e as { name: string }).name)).toEqual(['shell']);
    const costs = events.filter((e) => e.kind === 'usage').map((e) => (e as { usage: { cost_usd?: number } }).usage);
    expect(costs.map((u) => u.cost_usd)).toEqual([0.0123, 0.0123]);
    expect(events.at(-1)).toEqual({ kind: 'result', ok: true });
  });
});

describe('OpencodeAdapter parse (VM-1153)', () => {
  const a = new OpencodeAdapter({ now });
  const parse = (name: string) => lines(name).flatMap((l) => a.parse(l));

  it('a recorded tool call: session, tool, usage + context per step, text and the result', () => {
    const events = parse('recorded-tool-call.jsonl');
    expect(events.map((e) => e.kind)).toEqual([
      'session',
      'tool',
      'usage',
      'context',
      'session',
      'text',
      'usage',
      'context',
      'result',
    ]);
    expect(events[0]).toEqual({ kind: 'session', sessionId: 'ses_db60fdd33ffe5rB57H7ofiZJii' });
    expect(events[1]).toEqual({ kind: 'tool', name: 'shell', input: { command: 'echo hello > hi.txt' } });
    expect(events[2]).toEqual({
      kind: 'usage',
      model: '',
      usage: { input: 200, output: 34, cache_read: 1000, cache_write: 0, requests: 1 },
    });
    expect(events[3]).toEqual({ kind: 'context', tokens: 1234 });
    expect(events[5]).toEqual({ kind: 'text', text: 'Done: wrote hi.txt.' });
    expect(events.at(-1)).toEqual({ kind: 'result', ok: true });
  });

  it('a resumed session keeps its id', () => {
    const ids = new Set(
      [...parse('recorded-tool-call.jsonl'), ...parse('recorded-resume.jsonl')]
        .filter((e): e is Extract<AgentEvent, { kind: 'session' }> => e.kind === 'session')
        .map((e) => e.sessionId),
    );
    expect([...ids]).toEqual(['ses_db60fdd33ffe5rB57H7ofiZJii']);
  });

  it('a rate-limit retry is a usage limit with the reset from retryAfterMs (the node stops the CLI)', () => {
    const events = parse('recorded-429.jsonl');
    expect(events).toEqual([
      { kind: 'session', sessionId: 'ses_db60f4b93ffe7cWJd32ckAve51' },
      {
        kind: 'limit',
        message: 'Rate limit exceeded: free-models-per-day',
        reason: 'usage',
        resetAt: new Date(1796536842706 + 3_600_000).toISOString(),
      },
    ]);
  });

  it('errors: a refused key is an auth error, an unknown model a plain error; both end the run', () => {
    expect(parse('recorded-401.jsonl').slice(1)).toEqual([
      { kind: 'error', message: 'Incorrect API key provided', reason: 'auth' },
      { kind: 'result', ok: false, summary: 'Incorrect API key provided' },
    ]);
    expect(parse('recorded-no-route.jsonl')).toEqual([
      { kind: 'error', message: 'Model unavailable: nope/none' },
      { kind: 'result', ok: false, summary: 'Model unavailable: nope/none' },
    ]);
  });

  it('credits, other retries, cost, other finish reasons and noise', () => {
    const ev = (o: Record<string, unknown>) => JSON.stringify({ timestamp: 1, sessionID: 's', ...o });
    expect(
      a.parse(
        ev({ type: 'retry', attempt: 1, error: { type: 'provider.api', message: 'Payment required', status: 402 } }),
      ),
    ).toEqual([{ kind: 'limit', message: 'Payment required', reason: 'credits' }]);
    expect(
      a.parse(ev({ type: 'retry', attempt: 1, error: { type: 'provider.api', message: 'overloaded', status: 503 } })),
    ).toEqual([]);
    expect(
      a.parse(
        ev({
          type: 'retry',
          attempt: 1,
          nextRetryAt: Date.parse('2026-12-07T13:00:00Z'),
          error: { type: 'provider.rate-limit', message: 'slow down' },
        }),
      ),
    ).toEqual([{ kind: 'limit', message: 'slow down', reason: 'usage', resetAt: '2026-12-07T13:00:00.000Z' }]);
    const finish = (reason: string, cost = 0) =>
      a.parse(
        ev({
          type: 'step_finish',
          part: { reason, cost, tokens: { input: 5, output: 1, reasoning: 2, cache: { read: 0, write: 3 } } },
        }),
      );
    expect(finish('stop', 0.0125)).toEqual([
      {
        kind: 'usage',
        model: '',
        usage: { input: 5, output: 1, cache_read: 0, cache_write: 3, requests: 1, reasoning: 2, cost_usd: 0.0125 },
      },
      { kind: 'context', tokens: 9 },
      { kind: 'result', ok: true },
    ]);
    expect(finish('length').at(-1)).toEqual({ kind: 'result', ok: false, summary: 'the model hit its output limit' });
    expect(finish('tool-calls').map((e) => e.kind)).toEqual(['usage', 'context']);
    expect(a.parse('INFO starting server')).toEqual([]);
    expect(a.parse('{"type":"text","part":{"text":"  "}}')).toEqual([]);
    expect(a.parse('{broken')).toEqual([]);
    expect(a.parse(ev({ type: 'reasoning', part: { text: 'hmm' } }))).toEqual([]);
  });

  it('every recorded fixture conforms to OPENCODE_OUTPUT_SCHEMA', () => {
    for (const name of [
      'recorded-tool-call.jsonl',
      'recorded-resume.jsonl',
      'recorded-429.jsonl',
      'recorded-401.jsonl',
      'recorded-no-route.jsonl',
    ]) {
      expect(checkConformance('opencode', lines(name)).drift, name).toEqual([]);
    }
  });
});

describe('HARNESS_OF (VM-1153)', () => {
  it('maps each provider to the CLI that runs it', () => {
    expect(HARNESS_OF).toEqual({
      claude: 'claude',
      codex: 'codex',
      gemini: 'opencode',
      openrouter: 'opencode',
      ollama: 'claude',
    });
    expect(harnessOf('gemini')).toBe('opencode');
    expect(harnessOf('toString')).toBeUndefined();
    expect(harnessOf('nope')).toBeUndefined();
  });
});
