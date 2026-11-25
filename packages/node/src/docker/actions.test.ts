import { managedLabels, type NodeDockerActionMessage } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { dockerActions, isMutatingAction, type ActionEngine } from './actions.js';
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
    expect(calls.some(([m]) => m === 'POST')).toBe(false);
    expect(await run(msg({ target: 'pg', allow_unmanaged: true }))).toEqual({ ok: true, result: {} });
    expect(await run(msg({ target: 'nope' }))).toMatchObject({ ok: false, error: { code: 'not_found' } });
    // Without the engine request line (task 250).
    expect(await run(msg({ action: 'container.rm' }))).toEqual({
      ok: false,
      error: { code: 'conflict', message: 'cannot remove container "c1": container is running' },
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
