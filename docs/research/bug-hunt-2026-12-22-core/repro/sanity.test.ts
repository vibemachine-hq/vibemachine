// VM-2222 bug hunt: sanity check that the hunt config runs product code and the master's test helpers.
import { expect, it } from 'vitest';
import { memoryDb } from '../../../../packages/master/test/db.js';

it('memoryDb works', () => {
  const mdb = memoryDb();
  const p = mdb.repos.projects.create({ slug: 'p', name: 'P' });
  expect(p.slug).toBe('p');
  mdb.close();
});
