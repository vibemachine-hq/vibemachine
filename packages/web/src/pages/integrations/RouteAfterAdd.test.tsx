// Routing offered right after a notify channel is added (VM-2194): the preselection and the config patch it writes.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import type { ConnectionResult } from '../../ui/connectionTest.js';
import { ROUTE_AFTER_ADD, routeToPatch } from './model.js';
import { EFFECTIVE_CONFIG_KEY, RouteAfterAdd } from './RouteAfterAdd.js';

function render(routes: Record<string, string[]>, result?: ConnectionResult) {
  const c = new QueryClient();
  c.setQueryData(EFFECTIVE_CONFIG_KEY, { version: 3, effective: { notifications: { routes } } });
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/integrations/notifications">
        <RouteAfterAdd
          id="01JINT00000000000000000009"
          name="ntfy-phone"
          onClose={() => undefined}
          {...(result ? { result } : {})}
        />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

/** The checkbox of the row whose label is `label`: `checked`, `disabled` or ''. */
function box(html: string, label: string): string {
  const at = html.indexOf(`>${label}<`);
  expect(at, label).toBeGreaterThan(-1);
  const input = html.slice(html.lastIndexOf('<input', at), html.indexOf('>', html.lastIndexOf('<input', at)) + 1);
  return [/checked/.test(input) ? 'checked' : '', /disabled/.test(input) ? 'disabled' : ''].filter(Boolean).join(' ');
}

describe('routing right after Add (VM-2194)', () => {
  it('offers every event with the urgent inbox, approvals, run failed and health ticked, and a test message', () => {
    const html = render({ digest: ['webpush'] });
    expect(html).toContain('ntfy-phone added');
    expect(html).toContain('ntfy-phone gets nothing until events are routed to it');
    expect(box(html, 'Inbox · blocking or urgent')).toBe('checked');
    expect(box(html, 'Inbox · approval')).toBe('checked');
    expect(box(html, 'Run failed')).toBe('checked');
    expect(box(html, 'System health')).toBe('checked');
    expect(box(html, 'Inbox · question (non-blocking)')).toBe('');
    expect(box(html, 'Morning digest')).toBe('');
    expect(html).toContain('Send a test message');
    expect(html).toContain('Send these here');
    expect(html).toContain('Skip');
    expect(html).toContain('href="/settings/notifications"');
  });

  it('after a failed test it says so and still offers the events (VM-2676)', () => {
    const failed = { ok: false, summary: 'Connection refused', checks: [], tested_at: null };
    const html = render({}, failed);
    expect(html).toContain('Connection refused');
    expect(html).toContain('ntfy-phone is saved all the same');
    expect(box(html, 'Run failed')).toBe('checked');
    expect(html).toContain('Send these here');
    // A test that could not tell is no failure; a passed one needs no word.
    expect(render({}, { ...failed, not_tested: true })).not.toContain('saved all the same');
    expect(render({}, { ...failed, ok: true })).not.toContain('Connection refused');
  });

  it('an event already routed to it shows ticked and fixed', () => {
    expect(box(render({ digest: ['ntfy-phone'] }), 'Morning digest')).toBe('checked disabled');
  });

  it('the patch adds the name to the picked rows only, once, keeping what they route', () => {
    expect(ROUTE_AFTER_ADD).toEqual(['inbox_blocking', 'inbox_approval', 'run_failed', 'health']);
    const routes = { inbox_blocking: ['webpush', 'telegram'], run_failed: ['ntfy-phone'], digest: ['webpush'] };
    expect(routeToPatch('ntfy-phone', ROUTE_AFTER_ADD, routes)).toEqual({
      notifications: {
        routes: {
          inbox_blocking: ['webpush', 'telegram', 'ntfy-phone'],
          inbox_approval: ['ntfy-phone'],
          health: ['ntfy-phone'],
        },
      },
    });
    expect(routeToPatch('ntfy-phone', ['run_failed'], routes)).toBeNull();
    expect(routeToPatch('ntfy-phone', [], undefined)).toBeNull();
  });
});
