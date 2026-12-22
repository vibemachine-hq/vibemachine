// VM-2222: the owner's Run now on a device-triggered runbook's question is refused in a paused project: the answer starts
// the runbook as its own trigger (`runbook:<id>`, runbooks/service.ts `onInboxAnswered`), which VM-2019 made an
// automatic start. The same answer on a scheduled runbook's question starts it (schedules/service.ts, fixed there only).
// Expected: SPEC §3.x Status actions (VM-2019): "the owner's or a controller's Run now on a runbook question starts it
// by hand".
import type { Project, Run, Runbook } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { RunbookService, RUNBOOK_TRIGGER_OPTIONS } from '../../../../packages/master/src/runbooks/service.js';
import { automaticSession } from '../../../../packages/master/src/runs/service.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

let mdb: MasterDatabase;
let project: Project;
let rb: Runbook;
let notes: string[];
let started: string[];
let service: RunbookService;

beforeEach(() => {
  mdb = memoryDb();
  project = mdb.repos.projects.create({ slug: 'shop', name: 'Shop' }) as Project;
  rb = mdb.repos.runbooks.create({
    project_id: project.id,
    name: 'Flash board',
    prompt: 'flash the board',
    policy: 'ask',
    trigger: { kind: 'device_online', device: 'board' },
    created_by: 'owner',
  } as never) as Runbook;
  notes = [];
  started = [];
  service = new RunbookService({
    repos: mdb.repos,
    // RunService.start's pause rule for interactive sessions (runs/service.ts): automatic actors only.
    startChat: (p, _body, actor) => {
      if (p.status === 'paused' && automaticSession(actor)) {
        return Promise.reject(new Error(`project ${p.slug} is paused: no automatic run starts (${actor})`));
      }
      started.push(actor);
      return Promise.resolve({ id: 'R'.repeat(26) } as Run);
    },
    note: (_item, text) => void notes.push(text),
  });
});
afterEach(() => mdb.close());

const answer = (by: string) =>
  service.onInboxAnswered({
    id: 'I',
    created_by: `runbook:${rb.id}`,
    options: RUNBOOK_TRIGGER_OPTIONS,
    answer: { option: 'run', text: null, by, at: new Date().toISOString() },
  } as never);

describe.each(['active', 'paused'] as const)('Run now on the question in a project that is %s', (status) => {
  it("the owner's answer starts the runbook by hand", async () => {
    mdb.repos.projects.update(project.id, { status } as never);
    await answer('owner');
    expect({ started: started.length, notes }).toEqual({ started: 1, notes: [] });
  });
});
