// The permission check of `vibem integration test` and `vibem git provider test` (task VM-1420).
import { describe, expect, it } from 'vitest';
import { permissionLines } from './output.js';

describe('permissionLines (VM-1420)', () => {
  it('a GitHub App: each permission granted, missing or too low with its feature; the unsubscribed events', () => {
    expect(
      permissionLines({
        permissions: [
          { name: 'contents', required: 'write', granted: 'read', ok: false, feature: 'clone and push' },
          { name: 'actions', required: 'read', granted: null, ok: false, feature: 'CI logs' },
          { name: 'metadata', required: 'read', granted: 'read', ok: true, feature: 'lookups' },
        ],
        app_events: [
          { name: 'push', subscribed: true, feature: 'pushes' },
          { name: 'workflow_job', subscribed: false, feature: 'CI failures of Actions jobs' },
        ],
      }),
    ).toEqual([
      'permissions (granted / required — what needs it):',
      '  LOW     contents  read  / write  clone and push',
      '  MISSING actions   none  / read   CI logs',
      '  ok      metadata  read  / read   lookups',
      'App events: push',
      '  not subscribed: workflow_job (CI failures of Actions jobs; repo webhooks still deliver it)',
    ]);
  });

  it('a personal token: its scopes in one line; nothing known: nothing printed', () => {
    expect(permissionLines({ permissions_note: 'classic token scopes: repo' })).toEqual([
      'permissions: classic token scopes: repo',
    ]);
    expect(permissionLines({})).toEqual([]);
  });
});
