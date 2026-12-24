// Project export/import in the web UI (task VM-773).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { GitProviderEntry, Project, ProjectArchive, ProjectImportResult } from '@vibem/shared';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ExportProjectDialog,
  ExportProjectRow,
  ImportGitFields,
  ImportPlan,
  archiveRepos,
  countsText,
  exportFileName,
  importGit,
  planFor,
  readArchiveFile,
} from './ProjectArchive.js';

const render = (node: ReactNode) =>
  renderToString(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>,
  );

const archive = {
  format: 'vibem-project-archive',
  format_version: 1,
  exported_at: '2026-12-05T10:00:00.000Z',
  source: { version: '0.4.0', migration: null, project_id: 'p1', slug: 'shop', key_prefix: 'SHO', git_provider: null },
  options: { artifacts: false, transcripts: false },
  project: { name: 'Shop' },
  entities: {},
  secrets: [],
  refs: { mcp_servers: [], skills: [] },
  counts: { tasks: 12, milestones: 2, runs: 0 },
};

describe('project archive in the web UI (VM-773)', () => {
  it('names the download after the slug and lists the non-zero counts', () => {
    expect(exportFileName('shop')).toBe('shop.vibem-project.json');
    expect(countsText({ tasks: 12, milestones: 2, runs: 0, memory_entries: 3 })).toBe(
      'tasks 12 · milestones 2 · memory entries 3',
    );
    expect(countsText({})).toBe('nothing but the project');
  });

  it('reads a plain JSON archive and the CLI gzip one; refuses other files', async () => {
    const json = new TextEncoder().encode(JSON.stringify(archive));
    expect((await readArchiveFile(json)).source.slug).toBe('shop');
    expect((await readArchiveFile(new Uint8Array(gzipSync(json)))).counts.tasks).toBe(12);
    await expect(readArchiveFile(new TextEncoder().encode('hello'))).rejects.toThrow(/neither JSON/);
    await expect(readArchiveFile(new TextEncoder().encode('{"format":"other"}'))).rejects.toThrow(/no "format"/);
  });

  it('the plan shows repos with their action, what is missing here and the notes', () => {
    const result: ProjectImportResult = {
      dry_run: true,
      project: null,
      counts: { tasks: 12 },
      repos: [
        { name: 'main', role: 'primary', action: 'provisioned', remote: null },
        { name: 'app', role: 'code', action: 'provisioned', remote: null, history: true },
        { name: 'docs', role: 'docs', action: 'kept', remote: 'https://gitea.example.com/a/docs.git' },
      ],
      missing_secrets: ['NPM_TOKEN'],
      missing_refs: { mcp_servers: ['search'], skills: [] },
      notes: ['2 in-progress tasks reset to ready'],
    };
    const html = render(<ImportPlan result={result} />);
    expect(html).toContain('tasks 12');
    expect(html).toContain('new empty repo on this master’s git provider');
    expect(html).toContain('https://gitea.example.com/a/docs.git');
    expect(html).toContain('new repo on this master’s git provider with its history');
    expect(html).toContain('secret NPM_TOKEN, MCP server search');
    expect(html).toContain('2 in-progress tasks reset to ready');
  });

  it('a plan holds only for the archive and the choices it was checked with (VM-2677)', () => {
    const a = archive as unknown as ProjectArchive;
    const other = { ...archive } as unknown as ProjectArchive;
    const result = { dry_run: true } as unknown as ProjectImportResult;
    const checked = { archive: a, key: '{}', result };
    expect(planFor(checked, a, '{}')).toBe(result);
    expect(planFor(checked, a, '{"key_prefix":"ALF"}')).toBeNull();
    // The same choices for another file: a check that answers late is not its plan.
    expect(planFor(checked, other, '{}')).toBeNull();
    expect(planFor(checked, undefined, '{}')).toBeNull();
    expect(planFor(null, a, '{}')).toBeNull();
  });

  it('import: a provider and an address per repo; only what was filled in is sent (VM-2832)', () => {
    const repos = archiveRepos({
      entities: { repos: [{ name: 'app', remote: 'https://git.example.com/shop/app.git' }, { name: 'docs' }, {}] },
    } as unknown as ProjectArchive);
    expect(repos).toEqual([
      { name: 'app', remote: 'https://git.example.com/shop/app.git' },
      { name: 'docs', remote: '' },
    ]);
    const fields = (list: typeof repos) =>
      render(
        <ImportGitFields
          providers={[{ name: 'work', kind: 'github' } as unknown as GitProviderEntry]}
          repos={list}
          provider="work"
          remotes={{ docs: 'https://git.example.com/new/docs.git' }}
          onProvider={() => undefined}
          onRemote={() => undefined}
        />,
      );
    const html = fields(repos);
    expect(html).toContain('work (GitHub)');
    expect(html).toContain('aria-label="Address of app"');
    expect(html).toContain('placeholder="https://git.example.com/shop/app.git"');
    expect(html).toContain('value="https://git.example.com/new/docs.git"');
    expect(fields([])).not.toContain('Repo addresses');
    expect(importGit('', { app: '  ' })).toEqual({});
    expect(importGit('work', { app: ' https://x.example.com/a.git ', docs: '' })).toEqual({
      git_provider: 'work',
      remotes: { app: 'https://x.example.com/a.git' },
    });
  });

  it('export: one line on the page, the parts, artifacts and transcripts in its dialog (VM-2778)', () => {
    const shop = { id: 'p1', slug: 'shop', name: 'Shop' } as Project;
    const row = render(<ExportProjectRow project={shop} />);
    expect(row).toContain('Export…');
    expect(row).not.toContain('type="checkbox"');
    const html = render(<ExportProjectDialog project={shop} onClose={() => undefined} />);
    expect(html).toContain('Artifact list (metadata only)');
    expect(html).toContain('Finished runs with transcripts');
    expect(html).toContain('Repo history (git bundles)');
    expect(html).toContain('Export project');
    // What the archive really holds (VM-1257): no environments (gone since VM-991); pipelines travel since VM-1541.
    expect(html).not.toContain('environments');
    for (const part of ['lanes', 'runbooks', 'schedules', 'pause points', 'pipelines', 'history']) {
      expect(html).toContain(part);
    }
    // Parts to pick (VM-1487).
    expect(html).toContain('Settings (config, runbooks, schedules)');
    expect(html).toContain('Open tasks only');
  });
});
