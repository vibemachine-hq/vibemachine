// Settings › Updates & backups (task VM-579): the backup list, Back up now, the backups.* keys and the restore steps.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { BackupList, ConfigDocument } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { BACKUP_KEYS, BACKUPS_KEY, restorePath, scheduleLine, triggerLabel } from './BackupsSettings.js';
import { GlobalSettings } from './GlobalSettings.js';
import { GLOBAL_CONFIG_KEY } from './globalConfig.js';

const now = new Date().toISOString();
const doc = {
  layer: 'global',
  project_id: null,
  data: {},
  version: 1,
  updated_at: now,
  effective: {},
  explain: [
    { path: 'updates.check', value: true, source: 'default', overridden: [] },
    { path: 'updates.channel', value: 'stable', source: 'default', overridden: [] },
    { path: 'updates.interval_hours', value: 6, source: 'default', overridden: [] },
    { path: 'updates.command', value: null, source: 'default', overridden: [] },
    { path: 'whats_new.smoke_check', value: false, source: 'default', overridden: [] },
    { path: 'backups.interval_hours', value: 24, source: 'default', overridden: [] },
    { path: 'backups.keep', value: 7, source: 'default', overridden: [] },
    { path: 'backups.path', value: null, source: 'default', overridden: [] },
    { path: 'backups.transcripts', value: true, source: 'default', overridden: [] },
    { path: 'backups.registry', value: false, source: 'default', overridden: [] },
    { path: 'backups.project_files', value: false, source: 'default', overridden: [] },
    { path: 'backups.parts', value: null, source: 'default', overridden: [] },
  ],
} as unknown as ConfigDocument;

const item = (o: Partial<BackupList['items'][number]>): BackupList['items'][number] => ({
  name: 'vibem-backup-20261203T120000Z',
  path: '/data/backups/vibem-backup-20261203T120000Z',
  created_at: now,
  bytes: 52 * 1024 ** 2,
  migrations: 71,
  vibem_version: '0.9.0',
  trigger: 'scheduled',
  vault_key: 'included' as const,
  parts: ['database', 'vault_key', 'tls', 'git'],
  sizes: [],
  repos: null,
  sensitive: true,
  ...o,
});

function render(list: BackupList | undefined) {
  const c = new QueryClient();
  c.setQueryData(GLOBAL_CONFIG_KEY, doc);
  if (list) c.setQueryData(BACKUPS_KEY, list);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location="/settings/updates">
        <Routes>
          <Route path="/settings/*" element={<GlobalSettings />} />
        </Routes>
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('Settings › Updates & backups (VM-579)', () => {
  it('lists backups with time, size, trigger, migrations; key not included when the vault key is external', () => {
    const html = render({
      dir: '/data/backups',
      interval_hours: 24,
      keep: 7,
      items: [
        item({
          trigger: 'manual',
          vault_key: 'external',
          name: 'vibem-backup-20261203T130000Z',
          path: '/data/backups/vibem-backup-20261203T130000Z',
        }),
        item({}),
      ],
    });
    expect(html).not.toContain('coming soon');
    expect(html).toContain('Back up now');
    expect(html).toContain('owner-only');
    expect(html).toContain('Every 24 h into /data/backups, the newest 7 kept.');
    expect(html).toContain('vibem-backup-20261203T130000Z');
    expect(html).toContain('52 MB');
    expect(html).toContain('by hand');
    expect(html).toContain('scheduled');
    expect(html).toContain('71 migrations');
    expect(html.match(/key not included/g)).toHaveLength(1);
    // The restore commands name the newest backup.
    expect(html).toContain('vibem-master restore /data/backups/vibem-backup-20261203T130000Z --force');
    expect(html).toContain('systemctl stop vibemachine-master');
    // Every updates.* (VM-1334) and backups.* key and the update smoke check (VM-1132) is an inline row.
    for (const k of BACKUP_KEYS) expect(html).toContain(k);
    expect(html).toContain('Smoke check after an update');
  });

  it('empty list, and a master without a data dir (no Back up now, no restore)', () => {
    const empty = render({ dir: '/data/backups', interval_hours: null, keep: 3, items: [] });
    expect(empty).toContain('No backups yet.');
    expect(empty).toContain('No scheduled backups into /data/backups; the newest 3 kept.');
    expect(empty).toContain('vibem-master restore /data/backups/vibem-backup-&lt;time&gt; --force');
    const memory = render({ dir: null, interval_hours: null, keep: 0, items: [] });
    expect(memory).toContain('nothing to back up');
    expect(memory).not.toContain('Back up now');
    expect(memory).not.toContain('vibem-master restore');
    expect(render(undefined)).toContain('Loading…');
  });

  it('the restore commands name the newest backup with the database (VM-2384)', () => {
    const tls = { path: '/b/tls', parts: ['tls' as const] };
    expect(restorePath([tls, { path: '/b/full', parts: ['database', 'tls'] }])).toBe('/b/full');
    expect(restorePath([tls])).toBeNull();
  });

  it('labels', () => {
    expect(triggerLabel('admin')).toBe('vibem-master backup');
    expect(triggerLabel('other')).toBe('other');
    expect(scheduleLine({ dir: null, interval_hours: 6, keep: 2 })).toBe('Every 6 h, the newest 2 kept.');
  });
});
