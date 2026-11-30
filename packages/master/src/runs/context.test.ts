// Session context for the controller's automatic refresh (task VM-78): the current context wins over cumulative usage,
// the window comes from the provider, else the adapters' fallback table.
import type { Run } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { sessionContextTokens, sessionContextWindow } from './service.js';

const usage = { input: 200_000, output: 300_000, cache_read: 900_000, cache_write: 400_000, cost_usd: 0 };

describe('session context (task VM-78)', () => {
  it('uses the reported current context; older sessions fall back to the estimate of task 78', () => {
    expect(sessionContextTokens({ usage, context_tokens: 41_000 } as Run)).toBe(41_000);
    expect(sessionContextTokens({ usage, context_tokens: 0 } as Run)).toBe(0);
    expect(sessionContextTokens({ usage, context_tokens: null } as Run)).toBe(900_000);
  });

  it('takes the reported window, else the fallback per provider', () => {
    expect(sessionContextWindow({ provider: 'claude', model: 'claude-haiku-5-5', context_window: 1_000_000 })).toBe(
      1_000_000,
    );
    expect(sessionContextWindow({ provider: 'claude', model: 'claude-haiku-5-5', context_window: null })).toBe(200_000);
    expect(sessionContextWindow({ provider: 'codex', model: 'gpt-5.5-codex', context_window: null })).toBe(272_000);
  });
});
