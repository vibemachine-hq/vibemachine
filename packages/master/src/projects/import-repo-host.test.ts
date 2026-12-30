// An archived repo on a git integration of its own (VM-3117) comes back on the integration of that name, when it hosts
// the remote here; else it is linked by its URL and a note says why.
import type { GitProvider } from '@vibem/shared';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { FakeGitProvider } from '../git/index.js';
import type { ProjectGit } from '../git/providers.js';
import { newId } from '../db/ids.js';
import { ProjectExporter } from './export.js';
import { ProjectImporter } from './import.js';
import { ProjectService } from './service.js';

let db: MasterDatabase;
beforeEach(() => (db = memoryDb()));
afterEach(() => db.close());

async function setup() {
  const own = new FakeGitProvider();
  const personal = new FakeGitProvider('personal');
  const gitFor: ProjectGit = {
    forProject: () => own,
    forRepo: (r) => (r.host ? personal : own),
    nameFor: () => 'home',
    forNewProject: () => ({ name: 'home', git: own }),
  };
  const projects = new ProjectService({ db, git: own, gitFor });
  const p = await projects.create({ name: 'Shop' }, 'owner');
  const remote = (await personal.createRepo({ name: 'port' })).cloneUrl;
  db.repos.repos.create({ project_id: p.id, name: 'port', remote, host: 'personal', provider_access: true });
  const archive = new ProjectExporter({ db }).export(db.repos.projects.get(p.id)!);
  const load = async (host?: (ref: string) => Promise<{ name: string; git: GitProvider }>, name = 'Copy') => {
    const importer = new ProjectImporter({ db, projects, newId, gitFor, ...(host ? { host } : {}) });
    const r = await importer.import({ archive, name }, 'owner');
    return { notes: r.notes.join('\n'), row: db.repos.repos.getByName(r.project!.id, 'port')! };
  };
  return { personal, remote, load };
}

it('keeps the host that is here and hosts the remote', async () => {
  const t = await setup();
  const { notes, row } = await t.load((name) => Promise.resolve({ name, git: t.personal }));
  expect(row).toMatchObject({ host: 'personal', provider_access: true, remote: t.remote });
  expect(notes).not.toContain('git integration');
});

it('links by URL with a note when the host is missing or does not host the remote', async () => {
  const t = await setup();
  const missing = await t.load(() => Promise.reject(HttpError.notFound('integration personal not found')));
  expect(missing.row).toMatchObject({ host: null, provider_access: false, remote: t.remote });
  expect(missing.notes).toContain('integration personal not found');
  const other = await t.load((name) => Promise.resolve({ name, git: new FakeGitProvider() }), 'Copy 2');
  expect(other.row).toMatchObject({ host: null, provider_access: false });
  expect(other.notes).toContain('does not host the remote');
});
