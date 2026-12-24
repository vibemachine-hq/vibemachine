import { ChatRequestOwnerActionSpec, routes } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { ChatOwnerActions, OWNER_ACTION_REFUSED, operationOf } from './chat-owner-actions.js';

const spec = (method: string, path: string, body?: unknown) =>
  ChatRequestOwnerActionSpec.parse({ title: 'T', method, path, what: 'x', ...(body ? { body } : {}) });

describe('apply as owner (VM-998)', () => {
  it('finds the API call of a method and path; query and trailing slash ignored', () => {
    expect(operationOf('PATCH', '/projects/demo/config')?.operation).toBe('patchProjectConfig');
    expect(operationOf('PATCH', '/config/?x=1')?.operation).toBe('patchConfig');
    expect(operationOf('DELETE', '/projects/demo/config')).toBeUndefined();
  });

  it('every refused operation exists (a rename must not open it)', () => {
    for (const op of OWNER_ACTION_REFUSED) expect(Object.keys(routes), op).toContain(op);
  });

  it('refuses credentials, secrets, danger switches, shells and chat requests; takes ordinary owner calls', () => {
    const actions = new ChatOwnerActions();
    for (const [method, path] of [
      ['POST', '/secrets'],
      ['POST', '/config/danger'],
      ['POST', '/nodes/n1/exec'],
      ['POST', '/tokens'],
      ['POST', '/chat-requests/01M96Z0000000000000000000A/answer'],
      ['POST', '/auth/login'],
    ] as const) {
      expect(() => actions.checkSpec(spec(method, path)), path).toThrow(/cannot be applied from a chat/);
    }
    expect(() => actions.checkSpec(spec('POST', '/does-not-exist'))).toThrow(/no API call/);
    expect(actions.checkSpec(spec('PATCH', '/projects/demo/config', { gates: {} })).path).toBe('/projects/demo/config');
  });

  it('refuses if_match on a call without a version when it is proposed; a stored one still reaches the API', async () => {
    const actions = new ChatOwnerActions();
    const versioned = { ...spec('PATCH', '/config'), if_match: '"3"' };
    expect(actions.checkSpec(versioned)).toBe(versioned);
    const unversioned = { ...spec('DELETE', '/templates/web'), if_match: '"3"' };
    expect(() => actions.checkSpec(unversioned)).toThrow(/deleteTemplate has no version to check/);
    const error = { code: 'bad_request', message: 'no version', details: { reason: 'if_match_unsupported' } };
    const old = await actions.apply('R3', unversioned, async () => ({ status: 400, body: { error } }));
    expect(old).toMatchObject({ decision: 'failed', status: 400, error: { reason: 'if_match_unsupported' } });
  });

  it('turns the call into the answer: applied with the result, failed with the API error', async () => {
    const actions = new ChatOwnerActions();
    const calls: unknown[] = [];
    const ok = await actions.apply('R1', spec('PATCH', '/config', { a: 1 }), async (call, rid) => {
      calls.push({ call, rid });
      return { status: 200, body: { version: 2 } };
    });
    expect(calls).toEqual([{ call: { method: 'PATCH', url: '/config', body: { a: 1 } }, rid: 'chat-request.R1' }]);
    expect(ok).toEqual({ decision: 'applied', status: 200, result: { version: 2 } });
    const failed = await actions.apply('R2', spec('PATCH', '/config'), async () => ({
      status: 409,
      body: { error: { code: 'conflict', message: 'version mismatch', details: { reason: 'stale' } } },
    }));
    expect(failed).toEqual({
      decision: 'failed',
      status: 409,
      error: { code: 'conflict', message: 'version mismatch', reason: 'stale' },
    });
  });
});
