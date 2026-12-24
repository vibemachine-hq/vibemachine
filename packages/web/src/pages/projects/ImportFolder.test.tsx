// Projects › New › Import a folder (VM-2834): what the dialog shows in each state, and the archive made of a folder.
import type { AuthMe, FolderImportResult } from '@vibem/shared';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { ME_KEY } from '../../auth/AuthGate.js';
import { ErrorLine } from '../../ui/kit.js';
import { renderBothModes, renderInMode } from '../../ui/renderModes.js';
import { archiveProblem, archiveTitle, dropped, packFolder, refusal, withoutGit } from './folderUpload.js';
import { FolderPreview, FolderProgress, ImportFolderDialog } from './ImportFolder.js';

const text = (html: string) => html.replace(/<!-- -->/g, '').replace(/<[^>]+>/g, '');
const as = (scope: string) => ({
  seed: (c: { setQueryData: (k: readonly unknown[], v: unknown) => unknown }) =>
    void c.setQueryData(ME_KEY, { authenticated: true, scope } as unknown as AuthMe),
});
/** The `disabled` state of the button with this label. */
const disabled = (html: string, label: string) =>
  / disabled=""/.test(html.match(new RegExp(`<button[^>]*>${label.replaceAll('.', '\\.')}</button>`))![0]);

const plan: FolderImportResult = {
  dry_run: true,
  project: null,
  name: 'TV Tweaks',
  files: 42,
  bytes: 3 * 1024 * 1024,
  included: [],
  skipped_count: 1002,
  skipped: [
    { path: '.env', reason: 'looks like a secret' },
    { path: 'big/firmware.bin', reason: 'larger than 10 MB (24.0 MB)' },
  ],
};

describe('Import a folder dialog', () => {
  it('empty: asks for an archive or a folder; nothing to import yet', () => {
    const { simple, expert } = renderBothModes(<ImportFolderDialog onClose={() => undefined} />, as('owner'));
    for (const html of [simple, expert]) {
      expect(disabled(html, 'Choose a .zip or .tar.gz')).toBe(false);
      expect(disabled(html, 'Choose a folder')).toBe(false);
      expect(disabled(html, 'Import')).toBe(true);
      expect(html).not.toContain('folder-preview');
    }
    expect(expert).toContain('Leave out files larger than');
    expect(simple).not.toContain('Leave out files larger than');
  });

  it('refused: who may not import sees why and can choose nothing', () => {
    const html = renderInMode(<ImportFolderDialog onClose={() => undefined} />, 'expert', as('controller:global'));
    expect(html).toContain('Only the owner can import a folder.');
    for (const label of ['Choose a .zip or .tar.gz', 'Choose a folder', 'Import']) {
      expect(disabled(html, label), label).toBe(true);
    }
  });

  it('filled: the number of files, the size and every file left out with its reason', () => {
    const shown = text(renderInMode(<FolderPreview plan={plan} />, 'simple'));
    expect(shown).toContain('42 files, 3.0 MB will be imported.');
    expect(shown).toContain('1002 left out:');
    expect(shown).toContain('.envlooks like a secret');
    expect(shown).toContain('big/firmware.binlarger than 10 MB (24.0 MB)');
    expect(shown).toContain('and 1000 more');
    const none = text(renderInMode(<FolderPreview plan={{ ...plan, files: 0 }} />, 'simple'));
    expect(none).toContain('Nothing to import: every file is left out.');
  });

  it('an upload shows its progress and can be cancelled until the master has it all', () => {
    const at = (sent: number) =>
      renderInMode(<FolderProgress work={{ step: 'import', sent }} onCancel={() => undefined} />, 'simple');
    expect(at(0.42)).toContain('aria-valuenow="42"');
    expect(at(0.42)).toContain('Cancel upload');
    expect(at(1)).toContain('Creating the workshop…');
    expect(at(1)).not.toContain('Cancel upload');
  });

  it('error: the master’s refusal as a sentence, and files refused before the upload', () => {
    const html = renderInMode(<ErrorLine>{refusal(400, '"../x" is outside the folder')}</ErrorLine>, 'simple');
    expect(html).toContain('role="alert"');
    expect(html).toContain('is outside the folder.');
    expect(refusal(502)).toBe('The import failed (HTTP 502).');
    expect(archiveProblem({ name: 'a.rar', size: 5 })).toBe('a.rar is not a .zip or .tar.gz file.');
    expect(archiveProblem({ name: 'a.zip', size: 0 })).toBe('a.zip is empty.');
    expect(archiveProblem({ name: 'a.zip', size: 300 * 1024 * 1024 })).toContain('over the 256.0 MB limit');
    expect(archiveProblem({ name: 'A.TAR.GZ', size: 5 })).toBeNull();
    expect(archiveTitle('TV Tweaks.tar.gz')).toBe('TV Tweaks');
  });
});

describe('a folder packed in the browser', () => {
  const file = (path: string, data = '') => ({ path, file: new Blob([data]) });

  it('drops the folder’s .git and keeps a nested one as a marker only', () => {
    const files = ['a/x', 'a/.git/config', 'a/lib/y', 'a/lib/.git/HEAD', 'a/lib/.git/objects/1'].map((p) => file(p));
    expect(withoutGit(files).map((f) => f.path)).toEqual(['a/x', 'a/lib/y', 'a/lib/.git']);
  });

  it('is a tar.gz with sizes, long names and the flag of scripts', async () => {
    const long = `a/${'ü'.repeat(60)}.txt`;
    const packed = await packFolder([file('a/run.sh', '#!/bin/sh\n'), file(long, 'x'.repeat(600))]);
    const tar = gunzipSync(new Uint8Array(await packed.arrayBuffer()));
    expect(tar.toString('latin1', 0, 8)).toBe('a/run.sh');
    expect(tar.toString('latin1', 100, 107)).toBe('0000755');
    expect(tar.toString('latin1', 1024 + 156, 1024 + 157)).toBe('x');
    expect(tar.toString('utf8', 1536, 1536 + 150)).toContain(`path=${long}\n`);
    expect(tar.length % 512).toBe(0);
    await expect(packFolder([])).rejects.toThrow('The folder has no files.');
  });

  it('takes one thing from a drop', () => {
    const items = [{ webkitGetAsEntry: () => ({ isDirectory: true, name: 'TV' }) }];
    const drop = (d: unknown) => dropped(d as DataTransfer);
    expect(drop({ items, files: [new Blob([])] })).toMatchObject({ name: 'TV' });
    expect(drop({ items: [...items, ...items], files: [] })).toEqual({ problem: 'Drop one archive or one folder.' });
    expect(drop({ items: [], files: [] })).toHaveProperty('problem');
  });
});
