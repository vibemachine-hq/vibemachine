// The permission check on an integration card (task VM-1420).
import { renderToString } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PermissionsList, permissionsSummary } from './PermissionsList.js';

const perms = [
  { name: 'contents', required: 'write', granted: 'read', ok: false, feature: 'clone, push, merge' },
  { name: 'actions', required: 'read', granted: null, ok: false, feature: 'CI logs and Actions follow-ups' },
  { name: 'metadata', required: 'read', granted: 'read', ok: true, feature: 'repository lookups' },
];

describe('PermissionsList (VM-1420)', () => {
  it('summarises missing and too-low permissions', () => {
    expect(permissionsSummary(perms)).toBe('1 missing, 1 too low');
    expect(permissionsSummary([perms[2]!])).toBe('all 1 granted');
  });

  it('a GitHub App: open when something is missing, each row with its mark, levels and feature', () => {
    const html = renderToString(
      <PermissionsList
        check={{
          permissions: perms,
          app_events: [
            { name: 'push', subscribed: true, feature: 'pushes' },
            { name: 'workflow_job', subscribed: false, feature: 'CI failures' },
          ],
        }}
      />,
    );
    expect(html).toContain('<details open=""');
    expect(html).toContain('1 missing, 1 too low');
    expect(html).toMatch(/too low<\/span>.*contents.*read \/ write.*clone, push, merge/s);
    expect(html).toMatch(/missing<\/span>.*actions.*none \/ read.*CI logs and Actions follow-ups/s);
    expect(html).toContain('App events: push · not subscribed: workflow_job');
    // All granted: collapsed.
    expect(renderToString(<PermissionsList check={{ permissions: [perms[2]!] }} />)).not.toContain('open=""');
  });

  it('a personal token: its scopes in one line; no check: nothing', () => {
    expect(renderToString(<PermissionsList check={{ permissions_note: 'classic token scopes: repo' }} />)).toContain(
      'Permissions: classic token scopes: repo',
    );
    expect(renderToString(<PermissionsList check={null} />)).toBe('');
  });
});
