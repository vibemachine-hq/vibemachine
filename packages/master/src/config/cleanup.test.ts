// Deleting an entity clears it from every config layer (task VM-234).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { clearDeletedRefs } from './cleanup.js';

let mdb: MasterDatabase;
beforeEach(() => {
  mdb = memoryDb();
});
afterEach(() => mdb.close());

describe('clearDeletedRefs (task VM-234)', () => {
  it('removes an MCP server from every mode list of every layer; an emptied list raises one low item', () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    const b = mdb.repos.projects.create({ slug: 'beta', name: 'Beta' });
    mdb.repos.config.put({ mcp: { dev: ['context7', 'linear'], test: ['linear', 'playwright'] } });
    mdb.repos.projects.update(a.id, { config_overrides: { mcp: { dev: ['linear'] } } });
    mdb.repos.projects.update(b.id, { config_overrides: { budget: { daily_usd: 3 } } });
    const out = clearDeletedRefs({ repos: mdb.repos }, 'mcp', 'linear');
    expect(out).toEqual({ changed: ['global', 'alpha'], emptied: ['alpha'] });
    expect(mdb.repos.config.get()?.data).toEqual({ mcp: { dev: ['context7'], test: ['playwright'] } });
    expect(mdb.repos.projects.get(a.id)?.config_overrides).toEqual({ mcp: { dev: [] } });
    expect(mdb.repos.projects.get(b.id)?.config_overrides).toEqual({ budget: { daily_usd: 3 } });
    const items = mdb.repos.inbox.list({ status: 'open', type: 'health' });
    expect(items).toEqual([
      expect.objectContaining({
        title: 'Settings lost mcp linear in alpha',
        urgency: 'low',
        project_id: a.id,
        dedup_key: 'config-ref-cleared:mcp:linear:alpha',
      }),
    ]);
    // Nothing left to clear: no change, no second item.
    expect(clearDeletedRefs({ repos: mdb.repos }, 'mcp', 'linear')).toEqual({ changed: [], emptied: [] });
  });

  it('clears a secret setting (the key goes, the next layer applies) and limits itself to the layers given', () => {
    const a = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
    mdb.repos.config.put({ notifications: { ntfy: { token_secret: 'NTFY', url: 'https://ntfy.example.com' } } });
    mdb.repos.projects.update(a.id, { config_overrides: { skills: { dev: ['own-skill', 'vibem-protocol'] } } });
    expect(clearDeletedRefs({ repos: mdb.repos }, 'secret', 'NTFY')).toEqual({
      changed: ['global'],
      emptied: ['global'],
    });
    expect(mdb.repos.config.get()?.data).toEqual({ notifications: { ntfy: { url: 'https://ntfy.example.com' } } });
    mdb.repos.config.put({ skills: { dev: ['own-skill'] } });
    expect(clearDeletedRefs({ repos: mdb.repos }, 'skill', 'own-skill', { global: false, projectIds: [a.id] })).toEqual(
      {
        changed: ['alpha'],
        emptied: [],
      },
    );
    expect(mdb.repos.config.get()?.data).toEqual({ skills: { dev: ['own-skill'] } });
    expect(mdb.repos.projects.get(a.id)?.config_overrides).toEqual({ skills: { dev: ['vibem-protocol'] } });
  });
});
