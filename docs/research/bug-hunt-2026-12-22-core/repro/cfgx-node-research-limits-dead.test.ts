// VM-2222: the node settings "Max research runs" / "Max design runs" (max_runs_per_mode.research|design) and
// research/design in "Allowed modes" are still offered and accepted, but research and design work runs in dev runs
// since VM-1839, and placement compares only the run's mode: a node set to take no research work still gets it.
// Expected: SPEC §4.7.0 node settings: placement refuses the runs these settings name, or they are not offered at all
// (VM-1840 took research and design out of every per-mode config section).
import { randomBytes } from 'node:crypto';
import type { Node, Project } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeSettings, nodeSettingMeta } from '../../../../packages/shared/src/index.js';
import { memoryDb } from '../../../../packages/master/test/db.js';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';

let mdb: MasterDatabase;
let project: Project;
let node: Node;
let svc: RunService;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  node = mdb.repos.nodes.update(node.id, { status: 'ready' })!;
  svc = new RunService({ db: mdb, repos: mdb.repos, accounts, events, connectedNodes: () => mdb.repos.nodes.list() });
});
afterEach(() => mdb.close());

/** The settings as the API stores them; false = the catalog does not offer the key (then nothing to enforce). */
function set(settings: Record<string, unknown>): boolean {
  if (!NodeSettings.safeParse(settings).success) return false;
  mdb.repos.nodes.update(node.id, { settings } as never);
  return true;
}
const start = async (type: 'feature' | 'research') => {
  const task = mdb.repos.tasks.create({ project_id: project.id, title: 'Compare', type, status: 'ready' } as never);
  return svc.start(project, { task: task.key }, 'owner').then(
    () => 'started',
    (err: Error) => err.message,
  );
};

describe('node limits for research work', () => {
  it('control: the dev limit of the node refuses a run', async () => {
    expect(set({ 'max_runs_per_mode.dev': 0 })).toBe(true);
    expect(await start('feature')).toMatch(/at its dev run limit/);
  });

  it('"Max research runs" 0 keeps research work off the node, or does not exist', async () => {
    if (!nodeSettingMeta('max_runs_per_mode.research')) return;
    expect(set({ 'max_runs_per_mode.research': 0 })).toBe(true);
    expect(await start('research')).not.toBe('started');
  });

  it('"Allowed modes" without research keeps research work off the node, or does not offer it', async () => {
    if (!nodeSettingMeta('runtime.allowed_modes')!.options!.includes('research')) return;
    expect(set({ 'runtime.allowed_modes': ['dev', 'test', 'merge', 'controller', 'chat'] })).toBe(true);
    expect(await start('research')).not.toBe('started');
  });
});
