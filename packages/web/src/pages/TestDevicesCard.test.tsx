// Test devices on the Nodes page (VM-3120): who holds a device, the owner's mark and its end.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it } from 'vitest';
import { attachable, endOfUse, TEST_DEVICES_KEY, TestDevicesCard } from './TestDevicesCard.js';

const DEVICE = {
  id: '01MB26PXCMBWNDSSK944C8KY01',
  version: 1,
  name: 'Lab Board',
  connection: { type: 'ssh', host: '192.0.2.20', port: 22, username: 'root' },
  node: null,
  labels: ['arm64'],
  facts: null,
  facts_at: null,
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
  qc.setQueryData(TEST_DEVICES_KEY, items);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={qc}>
        <TestDevicesCard />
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

it('Android devices show what they are and can be paired over Wi-Fi only', () => {
  const facts = { model: 'Acme One', os: 'android', os_version: '14', api_level: 34, arch: 'arm64' };
  const rest = { screen: null, battery_percent: 80, free_mb: 2048 };
  const wifi = { type: 'adb_wifi', host: '192.0.2.30', port: 5555 };
  const html = render([{ ...DEVICE, connection: wifi, facts: { ...facts, ...rest } }]);
  expect(html).toContain('Android over Wi-Fi (ADB) · 192.0.2.30:5555');
  expect(html).toContain('Acme One · android 14 (API 34) · arm64 · battery 80 % · 2.0 GB free');
  expect(html).toContain('Pair…');
  const usb = { type: 'adb_usb', device_id: 'D1' };
  const attached = render([{ ...DEVICE, connection: usb, node: { id: 'N1', name: 'pi' } }]);
  expect(attached).toContain('Android over USB (ADB) · node pi');
  expect(attached).not.toContain('Pair…');
});

it('offers the devices of the nodes that fit the connection and are not taken', () => {
  const dev = (id: string, kind: string, serial?: string) => ({
    ...{ id, kind, label: '', name: id, connected: true },
    match: serial ? { serial } : {},
  });
  const nodes = [
    { name: 'pi', devices: [dev('A', 'usb', 'S1'), dev('B', 'usb'), dev('C', 'gpu'), dev('D', 'serial')] },
  ];
  const ids = (type: 'adb_usb' | 'node', taken: string[] = []) =>
    attachable(nodes as never, type, new Set(taken)).map((d) => d.id);
  expect(ids('adb_usb')).toEqual(['A']);
  expect(ids('node')).toEqual(['A', 'B', 'D']);
  expect(ids('node', ['A'])).toEqual(['B', 'D']);
});
