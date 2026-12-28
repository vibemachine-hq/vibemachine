import { managedLabels, type NodeDockerActionMessage } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import { containerLogFollower, dockerActions, isMutatingAction, type ActionEngine } from './actions.js';
import { DockerApiError } from './engine.js';

type Call = [string, string];

/** Fake engine: a few objects; records every call. */
function fakeEngine() {
  const calls: Call[] = [];
  const managed = managedLabels({ kind: 'run', createdBy: 'system', project: 'P', run: 'R' });
  const objects: Record<string, unknown> = {
    'GET /containers/web/json': { Id: 'c1', Config: { Labels: managed, Tty: false } },
    'GET /containers/tty/json': { Id: 'c3', Config: { Labels: managed, Tty: true } },
    'GET /containers/pg/json': { Id: 'c2', Config: { Labels: {} } },
    // Made by hand from a run's image: Docker copied the labels (VM-3088).
    'GET /containers/by-hand/json': { Id: 'c4', Image: 'sha256:built', Config: { Labels: managed } },
    'GET /images/sha256%3Abuilt/json': { Config: { Labels: managed } },
    'GET /images/vibem-project-p%3Av1/json': { Config: { Labels: managed } },
    'GET /volumes/vibem-cache-p': { Labels: managed },
  };
  const engine: ActionEngine = {
    json: (async (method: string, path: string) => {
      calls.push([method, path]);
      if (method === 'GET') {
        if (!(`${method} ${path}` in objects)) throw new DockerApiError(404, `no such object: ${path}`);
        return objects[`${method} ${path}`];
      }
      if (path === '/containers/c1?force=false') {
        // The engine's message format: request line (query dropped), then Docker's text.
        throw new DockerApiError(409, 'DELETE /containers/c1: cannot remove container "c1": container is running');
      }
      return undefined;
    }) as ActionEngine['json'],
    logs: async (id, opts) => {
      calls.push(['LOGS', `${id} tail=${opts?.tail} tty=${opts?.tty}`]);
      return 'line 1\nline 2\n';
    },
  };
  return { engine, calls };
}

const msg = (m: Partial<NodeDockerActionMessage>): NodeDockerActionMessage => ({
  type: 'docker.action',
  request_id: 'r1',
  action: 'container.stop',
  target: 'web',
  ...m,
});

describe('node docker actions (task 233)', () => {
  it('stops, restarts and removes managed containers by their resolved id', async () => {
    const { engine, calls } = fakeEngine();
    const run = dockerActions(engine);
    expect(await run(msg({}))).toEqual({ ok: true, result: {} });
    expect(await run(msg({ action: 'container.restart' }))).toEqual({ ok: true, result: {} });
    expect(await run(msg({ action: 'container.rm', force: true }))).toEqual({ ok: true, result: {} });
    expect(calls.filter(([m]) => m !== 'GET')).toEqual([
      ['POST', '/containers/c1/stop?t=10'],
      ['POST', '/containers/c1/restart?t=10'],
      ['DELETE', '/containers/c1?force=true'],
    ]);
  });

  it('returns logs (tail, TTY-aware) and inspect data', async () => {
    const { engine, calls } = fakeEngine();
    const run = dockerActions(engine);
    expect(await run(msg({ action: 'container.logs', tail: 5 }))).toEqual({
      ok: true,
      result: { logs: 'line 1\nline 2\n' },
    });
    await run(msg({ action: 'container.logs', target: 'tty' }));
    expect(calls.filter(([m]) => m === 'LOGS').map(([, a]) => a)).toEqual([
      'c1 tail=5 tty=false',
      'c3 tail=200 tty=true',
    ]);
    const inspect = await run(msg({ action: 'container.inspect' }));
    expect(inspect.result?.inspect).toMatchObject({ Id: 'c1' });
  });

  it('refuses unmanaged objects unless allowed, maps Docker errors to codes', async () => {
    const { engine, calls } = fakeEngine();
    const run = dockerActions(engine);
    expect(await run(msg({ target: 'pg' }))).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    for (const action of ['container.stop', 'container.rm'] as const) {
      expect(await run(msg({ action, target: 'by-hand' }))).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    }
    expect(calls.some(([m]) => m !== 'GET')).toBe(false);
    expect(await run(msg({ target: 'pg', allow_unmanaged: true }))).toEqual({ ok: true, result: {} });
    expect(await run(msg({ target: 'nope' }))).toMatchObject({ ok: false, error: { code: 'not_found' } });
    // Without the engine request line (task 250).
    expect(await run(msg({ action: 'container.rm' }))).toEqual({
      ok: false,
      error: { code: 'conflict', message: 'cannot remove container "c1": container is running' },
    });
  });

  describe('an image with several names (VM-3076)', () => {
    const ID = 'sha256:0643ed455b7c';
    const TAGS = ['10.0.1.5:3200/vibemachine/shop-run:bbe1', 'vibem-project-shop:bbe1'];
    const DIGEST = '10.0.1.5:3200/vibemachine/shop-run@sha256:99';
    /** Docker's rules: by id only with one name, a repository's digest goes with its last tag, the last name is it. */
    const daemon = (containers: unknown[] = []) => {
      let tags = [...TAGS];
      const deleted: string[] = [];
      const json = async (method: string, path: string) => {
        if (path.startsWith('/containers/json')) return containers;
        const ref = decodeURIComponent(/^\/images\/([^/?]+)/.exec(path)![1]!);
        if (method === 'GET') {
          const Labels = managedLabels({ kind: 'run', createdBy: 'system', project: 'P' });
          return { Id: ID, RepoTags: tags, RepoDigests: [DIGEST], Config: { Labels } };
        }
        deleted.push(ref);
        if (path.includes('force=true')) tags = [];
        else if (ref === ID) throw new DockerApiError(409, `DELETE /images/x: conflict: (must be forced)`);
        else if (!tags.includes(ref)) throw new DockerApiError(404, 'No such image');
        tags = tags.filter((t) => t !== ref);
        return undefined;
      };
      return { run: dockerActions({ json, logs: async () => '' } as ActionEngine), deleted, left: () => tags };
    };

    it('by id every name goes, without force', async () => {
      const d = daemon();
      expect(await d.run(msg({ action: 'image.rm', target: ID }))).toEqual({ ok: true, result: {} });
      expect(d.deleted).toEqual([...TAGS, DIGEST]);
      expect(d.left()).toEqual([]);
    });

    it('keeps every name while a container uses it', async () => {
      const d = daemon([{ Id: 'c9', Names: ['/vibem-run-9'], ImageID: ID }]);
      expect(await d.run(msg({ action: 'image.rm', target: ID }))).toEqual({
        ok: false,
        error: { code: 'conflict', message: 'image is used by container vibem-run-9' },
      });
      expect(d.deleted).toEqual([]);
    });

    it('a name removes only that name; force goes by id at once', async () => {
      const named = daemon();
      await named.run(msg({ action: 'image.rm', target: TAGS[1]! }));
      expect(named.left()).toEqual([TAGS[0]]);
      const forced = daemon();
      await forced.run(msg({ action: 'image.rm', target: ID, force: true }));
      expect(forced.deleted).toEqual([ID]);
    });
  });

  it('removes managed images and volumes (URL-encoded refs)', async () => {
    const { engine, calls } = fakeEngine();
    const run = dockerActions(engine);
    expect(await run(msg({ action: 'image.rm', target: 'vibem-project-p:v1' }))).toEqual({ ok: true, result: {} });
    expect(await run(msg({ action: 'volume.rm', target: 'vibem-cache-p', force: true }))).toEqual({
      ok: true,
      result: {},
    });
    expect(calls.filter(([m]) => m === 'DELETE')).toEqual([
      ['DELETE', '/images/vibem-project-p%3Av1?force=false'],
      ['DELETE', '/volumes/vibem-cache-p?force=true'],
    ]);
    expect(isMutatingAction('container.logs')).toBe(false);
    expect(isMutatingAction('image.rm')).toBe(true);
  });
});

describe('containerLogFollower (task 258)', () => {
  it('follows managed containers, unmanaged only when allowed, and names missing ones not_found', async () => {
    const { engine, calls } = fakeEngine();
    const follow = containerLogFollower({
      json: engine.json,
      followLogs: async (id, opts) => {
        calls.push(['FOLLOW', `${id} tail=${opts.tail} tty=${opts.tty}`]);
        return Readable.from([Buffer.from('a\n')]);
      },
    });
    const open = (container: string, allow = false) =>
      follow({ type: 'logs.open', stream_id: 's', container, tail: 5, ...(allow ? { allow_unmanaged: true } : {}) });
    const chunks: Buffer[] = [];
    for await (const c of await open('web')) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe('a\n');
    await open('tty');
    expect(calls.filter((c) => c[0] === 'FOLLOW')).toEqual([
      ['FOLLOW', 'c1 tail=5 tty=false'],
      ['FOLLOW', 'c3 tail=5 tty=true'],
    ]);
    await expect(open('pg')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(open('pg', true)).resolves.toBeDefined();
    await expect(open('nope')).rejects.toMatchObject({ code: 'not_found', message: 'container nope not found' });
  });
});
