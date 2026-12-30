// Builds page and the build line of a task attachment (task VM-3140): which build is which, and which one to use.
import type { Artifact, Build } from '@vibem/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { TaskAttachments, taskAttachmentsKey } from '../board/TaskAttachments.js';
import { groupPackages, idChunks, replacedBy, shownBuilds } from './buildModel.js';
import { BuildsPage } from './BuildsPage.js';
import { artifactBuildsKey, projectBuildsKey } from './buildQueries.js';

const build = (number: number, over: Partial<Build> = {}): Build => ({
  id: `B${number}`,
  version: 1,
  project_id: 'P',
  package: 'com.example.app',
  number,
  build_version: `1.${number}.0`,
  repo: null,
  commit: null,
  run_id: null,
  pipeline_run_id: null,
  artifact_id: `A${number}`,
  file: { name: 'app-release.apk', size: 2048, sha256: 'a'.repeat(64) },
  image: null,
  facts: null,
  tasks: [],
  tests: 'unknown',
  channel: 'test',
  recommended: false,
  superseded_by: null,
  notes: '',
  installs: [],
  created_at: `2026-12-${String(number).padStart(2, '0')}T10:00:00.000Z`,
  created_by: 'owner',
  ...over,
});
const old = build(4, {
  commit: '9b3e5a7c1d2f4e6a8b0c2d4e6f8a0b1c3d5e7f90',
  superseded_by: { id: 'B5', number: 5, build_version: '1.5.0' },
});
const current = build(5, { commit: 'c07d1e2f3a4b5c6d7e8f90a1b2c3d4e5f6a7b8c9', recommended: true });

/** React separates neighbouring texts with comments. */
const html = (c: QueryClient, node: React.ReactNode, url = '/') =>
  renderToString(
    <QueryClientProvider client={c}>
      <StaticRouter location={url}>{node}</StaticRouter>
    </QueryClientProvider>,
  ).replaceAll('<!-- -->', '');

const page = (builds: Build[], url?: string) => {
  const c = new QueryClient();
  c.setQueryData(projectBuildsKey('P'), builds);
  return html(c, <BuildsPage project={{ id: 'P', slug: 'shop' }} />, url);
};

describe('builds model (VM-3140)', () => {
  it('groups by package, newest first, and keeps the recommended and the linked build in a short list', () => {
    const many = Array.from({ length: 9 }, (_, i) => build(i + 1, { recommended: i === 0 }));
    const lib = build(1, { id: 'L1', package: 'lib', channel: 'stable', created_at: '2026-12-20T10:00:00.000Z' });
    const groups = groupPackages([...many, lib]);
    expect(groups.map((g) => [g.name, g.builds[0]!.number, g.channels])).toEqual([
      ['lib', 1, ['stable']],
      ['com.example.app', 9, ['test']],
    ]);
    expect(shownBuilds(groups[1]!.builds, 'B3').map((b) => b.number)).toEqual([9, 8, 7, 6, 5, 3, 1]);
  });

  it('names the build that loses the mark: same package and channel only', () => {
    const beta = build(6, { channel: 'beta', recommended: true });
    expect(replacedBy(old, 'test', [old, current, beta])?.id).toBe('B5');
    expect(replacedBy(old, 'beta', [old, current, beta])?.id).toBe('B6');
    expect(replacedBy(current, 'test', [old, current, beta])).toBeNull();
    expect(idChunks(Array.from({ length: 201 }, (_, i) => String(i))).map((c) => c.length)).toEqual([100, 100, 1]);
  });
});

describe('builds page (VM-3140)', () => {
  it('tells two builds of one file name apart by version, commit and date', () => {
    const rows = page([old, current]).split('<li').slice(1);
    expect(rows).toHaveLength(2);
    for (const [row, parts] of [
      [rows[0]!, ['1.5.0', 'c07d1e2', '5 Dec', '>recommended<']],
      [rows[1]!, ['1.4.0', '9b3e5a7', '4 Dec', 'superseded by 1.5.0']],
    ] as const) {
      expect(row).toContain('app-release.apk');
      for (const p of parts) expect(row).toContain(p);
    }
  });

  it('opens the linked build; says when its file is gone', () => {
    const gone = { ...old, artifact_id: null, tasks: [{ id: 'T', key: 'SH-3', title: 'Cover' }] };
    const out = page([gone, current], '/projects/shop/builds?build=B4');
    expect(out.match(/aria-expanded="true"/g)).toHaveLength(1);
    expect(out).toContain('href="/projects/shop/board?task=SH-3"');
    expect(out).toContain('The file is gone');
    expect(out).not.toContain('>Download<');
  });

  it('says what the page is for when there is none', () => {
    expect(page([])).toContain('No builds yet');
  });
});

it('a task attachment that is a build says recommended or superseded, with a link (VM-3140)', () => {
  const file = (id: string) =>
    ({
      id,
      run_id: null,
      task_ids: ['T'],
      kind: 'build',
      name: 'app-release.apk',
      mime: 'application/octet-stream',
      size: 2048,
      created_at: '2026-12-01T10:00:00.000Z',
    }) as unknown as Artifact;
  const c = new QueryClient();
  c.setQueryData(taskAttachmentsKey('T'), [file('A4'), file('A5'), file('X')]);
  c.setQueryData(artifactBuildsKey(['A4', 'A5', 'X']), [old, current]);
  const items = html(
    c,
    <TaskAttachments task={{ id: 'T', key: 'SH-1' }} project="shop" section={(_t, _r, body) => body} />,
  )
    .split('<li')
    .slice(1);
  expect(items).toHaveLength(3);
  expect(items[0]).toContain('href="/projects/shop/builds?build=B4"');
  expect(items[0]).toContain('superseded by 1.5.0');
  expect(items[1]).toContain('Build 1.5.0');
  expect(items[1]).toContain('>recommended<');
  expect(items[2]!.split('</li>')[0]).not.toContain('Build');
});
