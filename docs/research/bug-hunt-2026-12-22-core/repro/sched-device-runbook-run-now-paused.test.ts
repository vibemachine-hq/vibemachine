// VM-2222: the owner's Run now on a device-triggered runbook's question is refused in a paused project: the answer starts
// the runbook as its own trigger (`runbook:<id>`, runbooks/service.ts `onInboxAnswered`), which VM-2019 made an
// automatic start. The same answer on a scheduled runbook's question starts it (schedules/service.ts, fixed there only).
// Expected: SPEC §4.1 Project, paused (VM-2019): "the owner's or a controller's Run now on a runbook question starts it
// by hand". Real RunbookService and RunService; the device is a row, its event is passed on as app.ts does.
import { randomBytes } from 'node:crypto';
import type { InboxItem, Project, Run, Runbook } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AccountService } from '../../../../packages/master/src/accounts/index.js';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { EventBus } from '../../../../packages/master/src/events/bus.js';
import { RunbookService } from '../../../../packages/master/src/runbooks/service.js';
import { RunService } from '../../../../packages/master/src/runs/service.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let project: Project;
let rb: Runbook;
let deviceId: string;
let notes: string[];
let service: RunbookService;

beforeEach(() => {
  mdb = memoryDb();
  const events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  const vault = new SecretVault({ repos: mdb.repos, key: randomBytes(32) });
  vault.put({ name: 'CLAUDE_SETUP_TOKEN', value: 'sk-ant-oat01-abcdef' }); // secret-scan: allow (fake)
  const accounts = new AccountService({ db: mdb, repos: mdb.repos, vault, events });
  accounts.create({ provider: 'claude', name: 'c', kind: 'subscription', secret: 'CLAUDE_SETUP_TOKEN' }, 'owner');
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  mdb.repos.nodes.update(node.id, { status: 'ready', capacity: { ...node.capacity, max_runs: 5 } } as never);
  const runs = new RunService({
    db: mdb,
    repos: mdb.repos,
    accounts,
    events,
    connectedNodes: () => mdb.repos.nodes.list(),
  });
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  deviceId = mdb.repos.devices.create({
    node_id: node.id,
    kind: 'usb',
    match: { vendor: '10c4', product: 'ea60', serial: null },
    name: 'board',
    dev_path: '/dev/ttyUSB0',
    last_seen_at: new Date().toISOString(),
    connected: true,
    gpu: null,
  } as never).id;
  mdb.repos.devices.update(deviceId, { all_projects: true } as never);
  rb = mdb.repos.runbooks.create({
    project_id: project.id,
    name: 'Flash board',
    prompt: 'flash the board',
    policy: 'ask',
    trigger: { kind: 'device_online', device: 'board' },
    created_by: 'owner',
  } as never) as Runbook;
  notes = [];
  service = new RunbookService({
    repos: mdb.repos,
    startChat: (p, body, actor, opts) => runs.startChat(p, body, actor, opts),
    ask: (projectId, body, actor) =>
      mdb.repos.inbox.create({
        project_id: projectId,
        type: 'question',
        created_by: actor,
        ...body,
      } as never) as InboxItem,
    note: (_item, text) => void notes.push(text),
  });
});
afterEach(() => mdb.close());

describe.each(['active', 'paused'] as const)('Run now on the question in a project that is %s', (status) => {
  it("the owner's answer starts the runbook by hand", async () => {
    mdb.repos.projects.update(project.id, { status } as never);
    await service.onDeviceConnected(deviceId);
    const item = mdb.repos.inbox.list({ project_id: project.id, status: 'open' })[0]!;
    expect(item.created_by).toBe(`runbook:${rb.id}`);
    const answer = { option: 'run', text: null, by: 'owner', at: new Date().toISOString() };
    await service.onInboxAnswered({ ...item, answer } as InboxItem);
    const chats = mdb.repos.runs.list({ project_id: project.id }) as Run[];
    expect({ chats: chats.map((r) => r.mode), notes }).toEqual({ chats: ['chat'], notes: [] });
  });
});
