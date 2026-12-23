// Move to another master (task VM-2823): the card's and the import dialog's states, and which files are refused.
import type { SettingsImportResult } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { ApiError } from '../../lib/api.js';
import { renderBothModes } from '../../ui/renderModes.js';
import { IMPORT_SETTINGS_HREF } from './importSettingsLink.js';
import {
  ImportSettingsView,
  MoveMasterCard,
  MoveMasterView,
  readSettingsFile,
  type ImportSettingsViewProps,
  type MoveMasterViewProps,
} from './MoveMasterCard.js';

const noop = () => undefined;
const html = (node: React.ReactNode) =>
  renderToString(<StaticRouter location="/settings/updates">{node}</StaticRouter>).replaceAll('<!-- -->', '');
/** The opening tag of the button that shows `text`. */
const button = (page: string, text: string) =>
  page.match(/<button[^>]*>(?:(?!<\/button>).)*/g)?.find((b) => b.endsWith(text));
const off = (tag: string | undefined) => /<button[^>]*\sdisabled=""/.test(tag ?? '');

const card = (over: Partial<MoveMasterViewProps> = {}) =>
  html(<MoveMasterView refused={null} onExport={noop} onImport={noop} {...over} />);

const secrets = [{ name: 'GITEA_TOKEN', where: ['integration gitea'] }];
const file: ImportSettingsViewProps['file'] = {
  name: 'vibemachine.vibem-settings.json',
  archive: { exported_at: '2026-12-23T04:00:00.000Z', source: { version: '0.5.9', migration: null }, secrets },
};
const plan = (over: Partial<SettingsImportResult> = {}): SettingsImportResult => ({
  dry_run: true,
  config: ['limits.max_parallel_runs: 2 → 3'],
  items: [
    { entity: 'skills', name: 'release-notes', action: 'created' },
    { entity: 'pipelines', name: 'deploy', action: 'created', disabled: true, reason: 'check its secrets' },
    { entity: 'prompts', name: 'rules', action: 'updated' },
    { entity: 'integrations', name: 'gitea', action: 'skipped', reason: 'needs secret GITEA_TOKEN' },
    { entity: 'automations', name: 'nightly', action: 'exists' },
  ],
  missing_secrets: ['GITEA_TOKEN'],
  notes: ['secrets not on this master: GITEA_TOKEN (import the secrets file first)', 'config: a retired key'],
  ...over,
});
const dialog = (over: Partial<ImportSettingsViewProps> = {}) =>
  html(
    <ImportSettingsView
      file={file}
      result={undefined}
      onFile={noop}
      onRetry={noop}
      onImport={noop}
      onAddSecret={noop}
      onClose={noop}
      {...over}
    />,
  );

describe('Move to another master: the card', () => {
  it('names the three parts in their order, with links to the first two', () => {
    const page = card();
    const at = ['>Projects<', '>Secrets<', '>Settings<'].map((t) => page.indexOf(t));
    expect(at.every((i) => i > 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(page).toContain('href="/projects"');
    expect(page).toContain('href="/settings/secrets"');
    expect(page).toContain('Secret values are not in the file, only their names.');
    expect(off(button(page, 'Export settings'))).toBe(false);
  });

  it('exported: the file, what it holds, and that secret values are not in it', () => {
    const page = card({
      exported: { archive: { counts: { integrations: 2, skills: 1, nodes: 0 }, secrets }, size: 4096 },
    });
    expect(page).toContain('Downloaded vibemachine.vibem-settings.json (4 KB): 2 integrations, 1 skill.');
    expect(page).toContain('Secret values are not in it. The settings use 1 secret: ');
    expect(page).toContain('GITEA_TOKEN');
  });

  it('refused: both buttons are off and the reason is shown; a failed export shows its error', () => {
    const page = card({ refused: 'Only the owner exports and imports the settings.' });
    expect(off(button(page, 'Export settings'))).toBe(true);
    expect(off(button(page, 'Import settings…'))).toBe(true);
    expect(page).toContain('Only the owner exports and imports the settings.');
    expect(card({ error: new ApiError(403, 'forbidden', 'owner scope required') })).toContain('Owner scope required.');
  });

  it('expert mode only, unless a link asks for the import', () => {
    const { simple, expert } = renderBothModes(<MoveMasterCard />, { location: '/settings/updates' });
    expect(simple).toBe('');
    expect(expert).toContain('Move to another master');
    expect(expert).not.toContain('role="dialog"');
    const linked = renderBothModes(<MoveMasterCard />, { location: IMPORT_SETTINGS_HREF });
    expect(linked.simple).toContain('role="dialog"');
    expect(linked.simple).toContain('Move to another master');
  });
});

describe('Import settings: the dialog', () => {
  it('empty: asks for the file, Import is off', () => {
    const page = dialog({ file: null });
    expect(page).toContain('no file chosen');
    expect(off(button(page, 'Import'))).toBe(true);
    expect(page).not.toContain('settings-plan');
  });

  it('the plan: config, items by action with their reasons, and Import with the number of changes', () => {
    const page = dialog({ result: plan() });
    expect(page).toContain('The import makes 4 changes.');
    expect(page).toContain('2 → 3');
    for (const t of ['To create', 'To update', 'Skipped', 'release-notes', 'needs secret GITEA_TOKEN', 'switched off'])
      expect(page).toContain(t);
    expect(page).toContain('1 item already here, kept as it is');
    expect(page).toContain('config: a retired key');
    expect(off(button(page, 'Import 4 changes'))).toBe(false);
  });

  it('missing secrets: each with its use and an Add button, not repeated in the notes', () => {
    const page = dialog({ result: plan() });
    expect(page).toContain('aria-label="Add GITEA_TOKEN"');
    expect(page).toContain('used by integration gitea');
    expect(page).not.toContain('secrets not on this master');
  });

  it('nothing to change: says so and Import stays off', () => {
    const page = dialog({ result: plan({ config: [], items: [], missing_secrets: [], notes: [] }) });
    expect(page).toContain('Nothing changes');
    expect(off(button(page, 'Import'))).toBe(true);
  });

  it('checking and importing: no second press', () => {
    expect(dialog({ busy: 'checking' })).toContain('Checking what would change…');
    expect(off(button(dialog({ result: plan(), busy: 'importing' }), 'Importing…'))).toBe(true);
  });

  it('refused by the master: the reason and Check again; a refused file: its reason', () => {
    const page = dialog({ error: new ApiError(403, 'forbidden', 'owner scope required') });
    expect(page).toContain('Owner scope required.');
    expect(page).toContain('Check again');
    expect(off(button(page, 'Import'))).toBe(true);
    const bad = dialog({ file: null, fileError: 'This is a secrets file.' });
    expect(bad).toContain('This is a secrets file.');
    expect(bad).not.toContain('Check again');
  });

  it('done: what was imported, and only Done is left', () => {
    const page = dialog({ result: plan({ dry_run: false }) });
    expect(page).toContain('Settings imported: 4 changes.');
    expect(page).toContain('Created');
    expect(page).not.toContain('Choose file');
    expect(button(page, 'Done')).toBeDefined();
  });

  it('done without the config: the refusal is an error, not a note', () => {
    const page = dialog({
      result: plan({ dry_run: false, config: [], notes: ['the config was not imported: invalid global config'] }),
    });
    expect(page).toMatch(/role="alert"[^>]*>The config was not imported: invalid global config\./);
    expect(page).not.toContain('aria-label="Notes"');
  });
});

describe('readSettingsFile', () => {
  const bytes = (v: unknown) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
  const ok = { format: 'vibem-settings-archive', format_version: 1, source: {}, config: {}, entities: {}, secrets: [] };

  it('reads plain and gzip-compressed files', async () => {
    expect(await readSettingsFile(bytes(ok))).toEqual(ok);
    const gz = new Blob([JSON.stringify(ok)]).stream().pipeThrough(new CompressionStream('gzip'));
    expect(await readSettingsFile(new Uint8Array(await new Response(gz).arrayBuffer()))).toEqual(ok);
  });

  it('refuses another kind of file and a newer format with a reason', async () => {
    await expect(readSettingsFile(bytes('\u0000tar'))).rejects.toThrow('holds no readable JSON');
    await expect(readSettingsFile(bytes('null'))).rejects.toThrow('not a settings file of VibeMachine');
    await expect(readSettingsFile(bytes({ format: 'vibem-project-archive' }))).rejects.toThrow('a project archive');
    await expect(readSettingsFile(bytes({ format: 'vibem-secrets' }))).rejects.toThrow('a secrets file');
    await expect(readSettingsFile(bytes({ ...ok, format_version: 2 }))).rejects.toThrow('newer VibeMachine (format 2');
    await expect(readSettingsFile(bytes({ ...ok, entities: undefined }))).rejects.toThrow('incomplete');
  });
});
