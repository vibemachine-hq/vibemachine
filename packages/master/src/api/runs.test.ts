// `GET /runs/:id/monitor` preview links (task 294): the preview-open link with an origin suffix, else the path mode.
import type { Run, RunMonitorSnapshot } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryDb } from '../../test/db.js';
import type { MasterDatabase } from '../db/index.js';
import { HttpError } from '../errors.js';
import { runMonitor } from './runs.js';

let mdb: MasterDatabase;
let run: Run;

beforeEach(() => {
  mdb = memoryDb();
  const project = mdb.repos.projects.create({ slug: 'alpha', name: 'Alpha' });
  const node = mdb.repos.nodes.create({ name: 'pi', url: 'http://pi', arch: 'arm64' } as never);
  run = mdb.repos.runs.create({
    project_id: project.id,
    mode: 'dev',
    provider: 'codex',
    model: 'm',
    effort: 'low',
    node_id: node.id,
    status: 'running',
  } as never) as Run;
});
afterEach(() => mdb.close());

const snapshot = (): RunMonitorSnapshot => ({
  run_id: run.id,
  collected_at: new Date().toISOString(),
  container: null,
  processes: [],
  ports: [
    { port: 8000, address: '0.0.0.0', pid: 30 },
    { port: 9999, address: '0.0.0.0', pid: 31 },
  ],
  children: [],
  error: null,
});
const nodes = { runMonitor: () => Promise.resolve(snapshot()) };
const transcripts = {
  activity: () => ({
    last_tool: null,
    subagent_calls: 0,
    last_event_at: null,
    background: [],
    wake: null,
    waiting: false,
  }),
};

describe('runMonitor previews (task 294)', () => {
  it('links preview-open when preview origins are on, only for allowed ports', async () => {
    const m = await runMonitor(mdb.repos, nodes, transcripts, run.id, () => '10-0-1-140.sslip.io');
    expect(m.previews).toEqual([{ port: 8000, path: `/api/v1/preview-open/${run.id}/8000`, mode: 'origin' }]);
  });

  it('uses the sandboxed path without a suffix (preview.host off)', async () => {
    const m = await runMonitor(mdb.repos, nodes, transcripts, run.id, () => null);
    expect(m.previews).toEqual([{ port: 8000, path: `/api/v1/preview/${run.id}/8000/`, mode: 'path' }]);
  });
});

describe('runMonitor of a disconnected node (task 355)', () => {
  it('answers with the transcript part and an error instead of a 409', async () => {
    const offline = {
      runMonitor: () => Promise.reject(HttpError.conflict('the node is not connected', { reason: 'node_unavailable' })),
    };
    const m = await runMonitor(mdb.repos, offline, transcripts, run.id);
    expect(m).toMatchObject({ container: null, processes: [], ports: [], children: [], previews: [] });
    expect(m.error).toMatch(/not connected/);
    expect(m.agent).toEqual({
      last_tool: null,
      subagent_calls: 0,
      last_event_at: null,
      background: [],
      wake: null,
      waiting: false,
    });
  });

  it('still fails on other node errors', async () => {
    const outdated = {
      runMonitor: () => Promise.reject(HttpError.conflict('old', { reason: 'node_outdated' })),
    };
    await expect(runMonitor(mdb.repos, outdated, transcripts, run.id)).rejects.toThrow('old');
  });
});
