// Config as code status panel under the config_sync.enabled switch (task VM-780).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CONFIG_SYNC_STATUSES, type ConfigSyncStatus, type Project } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import {
  actionText,
  ConfigSyncFact,
  ConfigSyncPanel,
  configSyncKey,
  SYNC_LABEL,
  syncDoneText,
  syncPill,
  SYNC_TONE,
  whereText,
} from './ConfigSyncPanel.js';

const project = { id: 'P1', slug: 'shop', name: 'Shop', status: 'active' } as Project;
const ITEM = '01JITEM0000000000000000001';
const status = (o: Partial<ConfigSyncStatus> = {}): ConfigSyncStatus => ({
  project_id: 'P1',
  enabled: true,
  path: '.vibemachine/project.yaml',
  repo: 'shop',
  branch: 'main',
  status: 'ok',
  error: null,
  item_id: null,
  git_sha: 'abc123',
  synced_at: new Date(Date.now() - 5 * 60_000).toISOString(),
  ...o,
});

function render(s: ConfigSyncStatus | undefined, pendingEnabled?: boolean) {
  const c = new QueryClient();
  if (s) c.setQueryData([...configSyncKey('P1'), 3], s);
  return renderToString(
    <MemoryRouter>
      <QueryClientProvider client={c}>
        <ConfigSyncPanel project={project} version={3} configKey={['config']} pendingEnabled={pendingEnabled} />
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe('ConfigSyncPanel (task VM-780)', () => {
  it('every status has a label and a tone; actions and the place read as sentences', () => {
    for (const s of CONFIG_SYNC_STATUSES) {
      expect(SYNC_LABEL[s]).toBeTruthy();
      expect(SYNC_TONE[s]).toBeTruthy();
    }
    expect(actionText('applied')).toContain('new config version');
    expect(actionText('committed')).toContain('Committed');
    expect(actionText(undefined)).toBeNull();
    expect(whereText({ path: 'x', repo: 'shop', branch: 'main' })).toBe('shop@main');
    expect(whereText({ path: 'x', repo: null, branch: null })).toContain('no workspace repo');
  });

  it('ok: in sync, the file in repo@branch, the last sync and Sync now', () => {
    const html = render(status());
    expect(html).toContain('in sync');
    expect(html).toContain('.vibemachine/project.yaml');
    expect(html).toContain('shop@main');
    expect(html).toContain('Last in sync 5 min ago');
    expect(html).toContain('Sync now');
    expect(html).not.toContain('Open inbox item');
  });

  it('conflict: the problem text and a link to the open inbox item', () => {
    const html = render(status({ status: 'conflict', item_id: ITEM }));
    expect(html).toContain('conflict');
    expect(html).toContain('pick a side in the inbox');
    expect(html).toContain(`href="/inbox?item=${ITEM}"`);
    expect(html).toContain('Open inbox item');
  });

  it('error: the master’s own problem text wins; never synced says so', () => {
    const html = render(status({ status: 'error', error: 'the project has no workspace repo', synced_at: null }));
    expect(html).toContain('the project has no workspace repo');
    expect(html).toContain('text-red');
    expect(html).toContain('Never synced');
  });

  it('off: no Sync now, a hint to turn it on; an unsaved switch asks to save', () => {
    const html = render(status({ enabled: false, status: 'off' }));
    expect(html).not.toContain('Sync now');
    expect(html).toContain('Turn the switch on and save');
    expect(render(status({ enabled: false, status: 'off' }), true)).toContain('Save to turn the sync on.');
    expect(render(undefined)).toContain('Loading the sync status');
  });

  it('on but not synced yet is not "in sync" (VM-2671)', () => {
    const html = render(status({ synced_at: null }));
    expect(html).toContain('not synced yet');
    expect(html).not.toContain('>in sync<');
    expect(syncPill(status()).label).toBe('in sync');
    expect(syncPill(status({ status: 'error', synced_at: null })).label).toBe('error');
  });

  it('the line of the last Sync now goes when the status moves on (VM-2671)', () => {
    const answer = status({ action: 'none' });
    expect(syncDoneText(status({ synced_at: answer.synced_at }), answer)).toContain('Already in sync');
    expect(syncDoneText({ ...answer, enabled: false, status: 'off' }, answer)).toBeNull();
    expect(syncDoneText({ ...answer, status: 'conflict' }, answer)).toBeNull();
    expect(syncDoneText({ ...answer, synced_at: new Date().toISOString() }, answer)).toBeNull();
    expect(syncDoneText(answer, undefined)).toBeNull();
    // Nothing done because of a problem: the problem line says so.
    const failed = status({ status: 'error', error: 'the project has no workspace repo', action: 'none' });
    expect(syncDoneText(failed, failed)).toBeNull();
  });

  it('the facts line: the state and a link to the switch', () => {
    const html = renderToString(
      <MemoryRouter>
        <ConfigSyncFact status={status({ status: 'approval', item_id: ITEM })} href="/s?setting=config_sync.enabled" />
      </MemoryRouter>,
    );
    expect(html).toContain('waiting for approval');
    expect(html).toContain('Details and inbox item');
  });
});
