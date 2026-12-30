// Network test devices on the Nodes page (VM-3120): who holds a device, the owner's mark and its end.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it } from 'vitest';
import { endOfUse, NETWORK_DEVICES_KEY, NetworkDevicesCard } from './NetworkDevicesCard.js';

const DEVICE = {
  id: '01MB26PXCMBWNDSSK944C8KY01',
  version: 1,
  name: 'Lab Board',
  host: '192.0.2.20',
  port: 22,
  username: 'root',
  credential: 'SP_LOGIN',
  notes: 'Do not flash it.',
  allowed_projects: [],
  all_projects: true,
  online: true,
  last_seen_at: null,
  lock_run_id: null,
  owner_use: null,
  holder: null,
};

const render = (items: unknown[]) => {
  const qc = new QueryClient();
  qc.setQueryData(NETWORK_DEVICES_KEY, items);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <NetworkDevicesCard />
      </QueryClientProvider>
    </MemoryRouter>,
  ).replaceAll('<!-- -->', '');
};

it('shows the holder with a link to its run, and the mark of the owner', () => {
  const holder = { run_id: 'R1', project_id: 'P1', project: 'shop', task_key: 'SHOP-1' };
  const held = render([{ ...DEVICE, holder }]);
  expect(held).toContain('href="/projects/shop/runs/R1"');
  expect(held).toContain('the run of SHOP-1');
  expect(held).toContain('I use it…');
  const marked = render([{ ...DEVICE, holder, owner_use: { since: '', until: null, note: 'playing' } }]);
  expect(marked).toContain('in use by you');
  expect(marked).toContain('no new run gets it');
  expect(marked).toContain('Free it');
  expect(render([{ ...DEVICE, online: false }])).toContain('offline · never seen');
  expect(render([])).toContain('None yet.');
});

it('the end of the mark: open, some hours, or a future time', () => {
  const now = Date.parse('2026-12-30T10:00:00Z');
  expect(endOfUse('', '', now)).toBeNull();
  expect(endOfUse('2', '', now)).toBe('2026-12-30T12:00:00.000Z');
  expect(endOfUse('at', '', now)).toBeUndefined();
  expect(endOfUse('at', '2026-12-30T09:00:00Z', now)).toBeUndefined();
  expect(endOfUse('at', '2026-12-30T11:00:00Z', now)).toBe('2026-12-30T11:00:00.000Z');
});
