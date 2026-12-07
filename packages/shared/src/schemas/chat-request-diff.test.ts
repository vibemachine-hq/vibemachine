import { describe, expect, it } from 'vitest';
import { ChatRequestDiffSpec, diffSummary } from './chat-request-diff.js';

describe('diff spec (VM-1000)', () => {
  const spec = ChatRequestDiffSpec.parse({
    title: 'Gates',
    target: 'config',
    subject: 'gates of demo',
    before: 'a',
    after: 'b',
    apply: { method: 'PATCH', path: '/api/v1/projects/demo/config', body: {} },
  });

  it('defaults format text and risk low; the prepared call drops the /api/v1 prefix', () => {
    expect(spec).toMatchObject({ format: 'text', risk: 'low', apply: { path: '/projects/demo/config' } });
    expect(ChatRequestDiffSpec.safeParse({ ...spec, target: 'secret' }).success).toBe(false);
    expect(ChatRequestDiffSpec.safeParse({ ...spec, apply: { method: 'GET', path: '/x' } }).success).toBe(false);
  });

  it('summarises every outcome and the reported result', () => {
    expect(diffSummary({ decision: 'applied', status: 200 }, spec)).toBe('applied: PATCH /projects/demo/config → 200');
    expect(diffSummary({ decision: 'rejected', reason: 'no' })).toBe('rejected: no');
    expect(
      diffSummary({ decision: 'approved', results: [{ item: 'change', status: 'failed', note: 'stale version' }] }),
    ).toBe('approved · failed: stale version');
    expect(diffSummary({ decision: 'failed', status: 409, error: { code: 'conflict', message: 'x' } }, spec)).toBe(
      'failed: PATCH /projects/demo/config → 409 conflict: x',
    );
  });
});
