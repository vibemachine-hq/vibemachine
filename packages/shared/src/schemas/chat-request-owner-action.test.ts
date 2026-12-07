import { describe, expect, it } from 'vitest';
import {
  ChatRequestOwnerActionInput,
  ChatRequestOwnerActionSpec,
  OWNER_ACTION_RESULT_MAX,
  ownerActionResult,
  ownerActionSummary,
} from './chat-request-owner-action.js';

const spec = ChatRequestOwnerActionSpec.parse({
  title: 'Turn off auto on mirror vbt',
  method: 'PATCH',
  path: '/api/v1/projects/demo/repos/workspace',
  body: { mirrors: [] },
  what: 'Stops the automatic push.',
});

describe('owner action spec (VM-998)', () => {
  it('drops the /api/v1 prefix and defaults the risk to medium', () => {
    expect(spec).toMatchObject({ path: '/projects/demo/repos/workspace', risk: 'medium' });
  });

  it.each([
    [{ method: 'GET', path: '/config' }, 'method'],
    [{ method: 'POST', path: 'config' }, 'an API path'],
    [{ method: 'POST', path: '/config with space' }, 'an API path'],
    [{ method: 'POST', path: '/config', what: '  ' }, 'what'],
  ])('refuses %j', (over, where) => {
    const r = ChatRequestOwnerActionSpec.safeParse({ title: 'T', what: 'x', ...over });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain(where);
  });

  it('takes apply or reject with a reason', () => {
    expect(ChatRequestOwnerActionInput.safeParse({ decision: 'apply' }).success).toBe(true);
    expect(ChatRequestOwnerActionInput.safeParse({ decision: 'reject' }).success).toBe(false);
    expect(ChatRequestOwnerActionInput.safeParse({ decision: 'apply', extra: 1 }).success).toBe(false);
  });

  it('summarises the outcome and cuts long results', () => {
    expect(ownerActionSummary({ decision: 'applied', status: 200 }, spec)).toBe(
      'applied: PATCH /projects/demo/repos/workspace → 200',
    );
    expect(
      ownerActionSummary(
        { decision: 'failed', status: 409, error: { code: 'conflict', message: 'stale version' } },
        spec,
      ),
    ).toBe('failed: PATCH /projects/demo/repos/workspace → 409 conflict: stale version');
    expect(ownerActionSummary({ decision: 'rejected', reason: 'not now' })).toBe('rejected: not now');
    expect(ownerActionResult({ ok: true })).toEqual({ ok: true });
    expect(ownerActionResult('')).toBeUndefined();
    const long = ownerActionResult({ text: 'x'.repeat(OWNER_ACTION_RESULT_MAX) }) as string;
    expect(long).toHaveLength(OWNER_ACTION_RESULT_MAX);
    expect(long.endsWith('…')).toBe(true);
  });
});
