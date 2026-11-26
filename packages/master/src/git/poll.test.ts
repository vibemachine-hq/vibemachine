// Polling of generic remotes (task 334): external pushes become repo.pushed events; own run branches and merges don't.
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startHttpGit } from '../../../node/test/http-git.js';
import { memoryDb } from '../../test/db.js';
import { listenOnTestPort } from '../../test/ports.js';
import type { MasterDatabase } from '../db/index.js';
import { EventBus } from '../events/bus.js';
import { gitLsRemote, RemotePoller, type RemoteHeads } from './poll.js';

let mdb: MasterDatabase;
let events: EventBus;
let projectId: string;
let remote: RemoteHeads;
let clock: number;
const sha = (c: string) => c.repeat(40);

beforeEach(() => {
  mdb = memoryDb();
  events = new EventBus({ repos: mdb.repos, transaction: mdb.transaction });
  projectId = mdb.repos.projects.create({ slug: 'p', name: 'P' }).id;
  remote = { main: sha('a') };
  clock = Date.parse('2026-11-24T12:00:00Z'); // memoryDb's clock starts 2026-11-24T10:00Z
});
afterEach(() => mdb.close());

function poller(seen: { url: string; user: string }[] = []) {
  return new RemotePoller({
    repos: mdb.repos,
    vault: { reveal: (name) => (name === 'GH' ? 'bot:pw' : 'tok') },
    events,
    now: () => clock,
    lsRemote: (url, cred) => {
      seen.push({ url, user: `${cred.username}:${cred.password}` });
      return Promise.resolve({ ...remote });
    },
  });
}
const pushed = () =>
  mdb.repos.events
    .list({ type: 'repo.pushed', order: 'asc' })
    .map((e) => e.data as { branch: string; before: string | null; after: string | null });

describe('RemotePoller (task 334)', () => {
  it('baseline first, then external moves, new and deleted branches; run branches and own merges are ignored', async () => {
    const gen = mdb.repos.repos.create({
      project_id: projectId,
      name: 'gen',
      remote: 'https://github.com/o/gen.git',
      credential: 'GH',
    });
    mdb.repos.repos.create({ project_id: projectId, name: 'prov', remote: 'http://gitea/o/prov.git' });
    const seen: { url: string; user: string }[] = [];
    const p = poller(seen);
    expect(await p.poll()).toBe(0); // baseline
    expect(seen).toEqual([{ url: 'https://github.com/o/gen.git', user: 'bot:pw' }]); // only the generic repo

    remote = { main: sha('b'), feature: sha('c'), 'vibem/run-01X': sha('d') };
    expect(await p.poll()).toBe(2);
    expect(pushed()).toEqual([
      expect.objectContaining({ branch: 'main', before: sha('a'), after: sha('b') }),
      expect.objectContaining({ branch: 'feature', before: null, after: sha('c') }),
    ]);
    expect(mdb.repos.events.list({ type: 'repo.pushed' })[0]).toMatchObject({ project_id: projectId });

    // Our own merge moved main: no event. The feature branch was deleted: event.
    events.publish({
      type: 'run.merged',
      actor: 'system',
      project_id: projectId,
      summary: 'merged',
      data: { repo: 'gen', branch: 'vibem/run-01X', base: 'main', result: { status: 'merged', sha: sha('e') } },
    });
    remote = { main: sha('e') };
    expect(await p.poll()).toBe(1);
    expect(pushed().at(-1)).toMatchObject({ branch: 'feature', before: sha('c'), after: null });
    expect(gen.credential).toBe('GH');
  });

  it('honours git.poll_minutes (0 = off) and survives remote failures', async () => {
    mdb.repos.repos.create({ project_id: projectId, name: 'gen', remote: 'https://h/o/gen.git', credential: 'GH' });
    const seen: { url: string; user: string }[] = [];
    const p = poller(seen);
    await p.tick();
    await p.tick(); // not due yet (default 5 min)
    expect(seen).toHaveLength(1);
    clock += 5 * 60_000;
    await p.tick();
    expect(seen).toHaveLength(2);
    mdb.repos.config.put({ git: { poll_minutes: 0 } });
    clock += 60 * 60_000;
    await p.tick();
    expect(seen).toHaveLength(2);

    const logs: string[] = [];
    const failing = new RemotePoller({
      repos: mdb.repos,
      vault: { reveal: () => 'x' },
      lsRemote: () => Promise.reject(new Error('401')),
      log: (msg) => logs.push(msg),
    });
    expect(await failing.poll()).toBe(0);
    expect(logs).toEqual(['remote poll failed']);
  });

  it('gitLsRemote lists the heads of a smart-HTTP remote with the credential', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'vibem-poll-'));
    try {
      const bare = join(tmp, 'r.git');
      execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', bare]);
      const work = join(tmp, 'w');
      execFileSync('git', ['init', '--quiet', '-b', 'main', work]);
      execFileSync('git', [
        '-C',
        work,
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@t',
        'commit',
        '--quiet',
        '--allow-empty',
        '-m',
        'x',
      ]);
      execFileSync('git', ['-C', work, 'push', '--quiet', bare, 'main', 'main:dev']);
      const head = execFileSync('git', ['-C', work, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      let url = '';
      let close: () => Promise<void> = () => Promise.resolve();
      await listenOnTestPort(async (port) => {
        const s = await startHttpGit(tmp, port, { username: 'bot', password: 'poll-334' });
        url = `${s.url}/r.git`;
        close = s.close;
      });
      try {
        expect(await gitLsRemote(url, { username: 'bot', password: 'poll-334' })).toEqual({ main: head, dev: head });
        await expect(gitLsRemote(url, { username: 'bot', password: 'wrong' })).rejects.toThrow(/ls-remote/);
      } finally {
        await close();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
