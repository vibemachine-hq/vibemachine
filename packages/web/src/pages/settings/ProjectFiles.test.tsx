// Project · Settings › Files (VM-3075).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Project, ProjectFileCopy, ProjectFiles } from '@vibem/shared';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { copyState, projectFilesKey, ProjectFilesSection, UploadPanel } from './ProjectFiles.js';

const now = new Date().toISOString();
const MB = 1024 ** 2;
const project = { id: 'P1', slug: 'shop', name: 'Shop' } as Project;
const none: ProjectFiles = {
  mount: '/vibem/files',
  rev: null,
  files: 0,
  bytes: 0,
  missing: 0,
  stored_bytes: 0,
  limit_bytes: 20 * 1024 ** 3,
  available_bytes: 90 * 1024 ** 3,
  in_backups: false,
  dir: '',
  items: [],
  truncated: false,
  copies: [],
  uploads: [],
};
const item = { executable: false, target: null, missing: false, added_at: now, added_by: 'owner' };
const copy = (o: Partial<ProjectFileCopy>): ProjectFileCopy => ({
  node_id: 'N1',
  node_name: 'pi5',
  state: 'ready',
  current: true,
  bytes: 30 * MB,
  bytes_done: 30 * MB,
  bytes_total: 30 * MB,
  error: null,
  updated_at: now,
  ...o,
});

function render(v: ProjectFiles) {
  const c = new QueryClient();
  c.setQueryData(projectFilesKey('P1', v.dir), v);
  return renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter
        location={`/projects/shop/settings?section=files${v.dir ? `&dir=${encodeURIComponent(v.dir)}` : ''}`}
      >
        <ProjectFilesSection project={project} />
      </StaticRouter>
    </QueryClientProvider>,
  );
}

describe('ProjectFilesSection', () => {
  it('says what the files are for and how to add them while there are none', () => {
    const html = render(none);
    expect(html).toContain('/vibem/files');
    expect(html).toContain('0 B of 20.0 GB used');
    expect(html).toContain('room for 90.0 GB on the master');
    expect(html).toContain('No files yet');
    expect(html).toContain('vibem files add &lt;path&gt; --project shop');
    expect(html).not.toContain('Copies on nodes');
  });

  it('lists a folder with its parents, the copies and unfinished uploads', () => {
    const html = render({
      ...none,
      rev: 'a'.repeat(64),
      files: 3,
      bytes: 30 * MB,
      missing: 1,
      dir: 'game/bin',
      items: [
        { ...item, name: 'lib', path: 'game/bin/lib', type: 'dir', size: 20 * MB, files: 2, sha256: null },
        {
          ...item,
          name: 'run',
          path: 'game/bin/run',
          type: 'file',
          size: 10 * MB,
          files: 1,
          sha256: 'b'.repeat(64),
          executable: true,
        },
        { ...item, name: 'cur', path: 'game/bin/cur', type: 'symlink', size: 0, files: 0, sha256: null, target: 'run' },
        {
          ...item,
          name: 'lost',
          path: 'game/bin/lost',
          type: 'file',
          size: 1,
          files: 1,
          sha256: 'c'.repeat(64),
          missing: true,
        },
      ],
      copies: [
        copy({}),
        copy({ node_id: 'N2', node_name: 'deck', state: 'fetching', current: false, bytes_done: 15 * MB }),
      ],
      uploads: [
        { id: 'U1', path: 'game/big.zip', size: 40 * MB, offset: 12 * MB, created_by: 'owner', updated_at: now },
      ],
    });
    expect(html).toContain('section=files&amp;dir=game"');
    expect(html).toContain('dir=game%2Fbin%2Flib');
    expect(html).toMatch(/10 MB · executable · added/);
    expect(html).toContain('link to run');
    expect(html).toContain('href="/nodes/N2"');
    expect(html).toContain(`content/${'b'.repeat(64)}?name=run`);
    // No download for a link, a folder or lost content.
    expect(html.match(/aria-label="Download /g)).toHaveLength(1);
    expect(html).toContain('1 file lost the content');
    expect(html).toContain('15 MB of 30 MB');
    expect(html).toContain('aria-valuenow="50"');
    expect(html).toContain('12 MB of 40 MB');
  });

  it('lists the files and says to add them again when all of them lost their content (VM-3150)', () => {
    const lost = { ...item, name: 'a.zip', path: 'a.zip', type: 'file' as const, size: MB, files: 1, missing: true };
    const html = render({ ...none, missing: 1, items: [{ ...lost, sha256: 'a'.repeat(64) }] });
    expect(html).not.toContain('No files yet');
    expect(html).toContain('1 file lost the content');
    expect(html).toContain('content missing');
    expect(html).toContain('aria-label="Remove a.zip"');
  });

  it('names the state of a copy', () => {
    expect(copyState(copy({})).word).toBe('complete');
    expect(copyState(copy({ current: false })).word).toBe('incomplete');
    expect(copyState(copy({ current: false, state: 'failed', error: 'no space' }))).toMatchObject({
      word: 'failed',
      text: 'no space',
    });
  });

  it('offers to go on with a failed upload', () => {
    const state = { files: 2, filesDone: 1, bytes: 4 * MB, bytesDone: MB, current: 'x', waiting: false };
    const html = renderToString(
      <UploadPanel projectId="P1" upload={{ ...state, status: 'failed', error: 'Too big.' }} />,
    );
    expect(html).toContain('Upload failed');
    expect(html).toContain('Too big.');
    expect(html).toContain('Go on');
    expect(html).toContain('aria-valuenow="25"');
  });
});
