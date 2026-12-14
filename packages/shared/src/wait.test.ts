import { describe, expect, it } from 'vitest';
import { RUN_LOG_STEPS } from './schemas/run.js';
import {
  checkWait,
  RUN_WAIT_STEPS,
  globMatch,
  nextWaitInterval,
  waitFor,
  waitSpecProblems,
  type WaitFetch,
} from './wait.js';

const fetchOf =
  (answers: Record<string, unknown | (() => unknown)>): WaitFetch =>
  (operationId) => {
    const a = answers[operationId];
    const v = typeof a === 'function' ? (a as () => unknown)() : a;
    return v instanceof Error ? Promise.reject(v) : Promise.resolve(v);
  };

describe('waits (VM-809)', () => {
  it('backs off from 1 s by ×1.5 up to 10 s', () => {
    const seq: number[] = [];
    let i: number | undefined;
    for (let n = 0; n < 8; n++) seq.push((i = nextWaitInterval(i)));
    expect(seq).toEqual([1000, 1500, 2250, 3375, 5063, 7595, 10000, 10000]);
  });

  it('globs are anchored, case-insensitive, * and ? only', () => {
    expect(globMatch('ui-audit-*', 'UI-Audit-pending.md')).toBe(true);
    expect(globMatch('*.png', 'a.png.txt')).toBe(false);
    expect(globMatch('a?c', 'abc')).toBe(true);
    expect(globMatch('a.c', 'abc')).toBe(false);
    expect(globMatch('(x)+', '(x)+')).toBe(true);
  });

  it('validates specs', () => {
    expect(waitSpecProblems({ kind: 'run', id: 'r' })).toEqual([]);
    expect(waitSpecProblems({ kind: 'run' })).toEqual(['run waits need an id']);
    expect(waitSpecProblems({ kind: 'job', id: 'j', until: 'ended' })).toEqual(['job waits take no state']);
    expect(waitSpecProblems({ kind: 'node', id: 'n', step: '1' })).toEqual([
      'only run and provision waits take a step',
    ]);
    expect(waitSpecProblems({ kind: 'run', id: 'r', step: 'merge' })).toEqual([]);
    expect(waitSpecProblems({ kind: 'run', id: 'r', step: 'gate' })[0]).toMatch(/^run step must be one of queued, /);
    expect(waitSpecProblems({ kind: 'run', id: 'r', step: 'push', until: 'ended' })).toEqual([
      'pass a state or a step, not both',
    ]);
    expect(waitSpecProblems({ kind: 'artifact' })).toEqual(['artifact waits need a task or a run']);
  });

  it('checks each kind', async () => {
    const run = (status: string) => fetchOf({ getRun: { id: 'R', status } });
    expect((await checkWait({ kind: 'run', id: 'R' }, run('running'))).outcome).toBe('pending');
    expect((await checkWait({ kind: 'run', id: 'R' }, run('idle'))).outcome).toBe('reached');
    expect((await checkWait({ kind: 'run', id: 'R', until: 'running' }, run('lost'))).outcome).toBe('never');
    expect((await checkWait({ kind: 'run', id: 'R', until: 'starting' }, run('starting'))).outcome).toBe('reached');

    const gone = Object.assign(new Error('not found'), { status: 404 });
    expect(await checkWait({ kind: 'node', id: 'pi' }, fetchOf({ getNode: gone }))).toEqual({
      outcome: 'pending',
      state: 'node pi not joined yet',
      item: null,
    });
    await expect(
      checkWait({ kind: 'node', id: 'pi' }, fetchOf({ getNode: Object.assign(new Error('x'), { status: 403 }) })),
    ).rejects.toThrow('x');
    const node = (status: string) => fetchOf({ getNode: { id: 'N', name: 'pi', status, cordon_reason: 'owner' } });
    expect((await checkWait({ kind: 'node', id: 'pi' }, node('cordoned'))).state).toBe('node pi cordoned (owner)');
    expect((await checkWait({ kind: 'node', id: 'pi' }, node('unreachable'))).outcome).toBe('pending');

    const prov = (status: string, steps: string[]) =>
      fetchOf({
        getProvision: {
          id: 'P',
          status,
          plan: { steps: steps.map((s, i) => ({ id: `s${i + 1}`, title: 't', status: s })) },
        },
      });
    expect((await checkWait({ kind: 'provision', id: 'P', step: '2' }, prov('executing', ['done']))).state).toBe(
      'provision P executing, no step 2 yet',
    );
    expect((await checkWait({ kind: 'provision', id: 'P', step: '2' }, prov('failed', ['done']))).outcome).toBe(
      'never',
    );
    expect((await checkWait({ kind: 'provision', id: 'P', step: 's1' }, prov('executing', ['skipped']))).outcome).toBe(
      'reached',
    );
    expect((await checkWait({ kind: 'provision', id: 'P', until: 'joining' }, prov('done', []))).outcome).toBe('never');

    const job = fetchOf({ getJob: { id: 'J', kind: 'gc', status: 'failed', error: 'boom' } });
    expect(await checkWait({ kind: 'job', id: 'J' }, job)).toMatchObject({
      outcome: 'reached',
      state: 'job gc J failed: boom',
    });

    const queries: unknown[] = [];
    const arts: WaitFetch = (_op, input) => {
      queries.push(input);
      return Promise.resolve({ items: [{ id: 'A', name: 'shot.png', kind: 'screenshot', created_at: '' }] });
    };
    expect((await checkWait({ kind: 'artifact', task: 'VM-1', name: '*.PNG' }, arts)).state).toBe(
      'artifact A screenshot shot.png',
    );
    expect((await checkWait({ kind: 'artifact', run: 'R', name: '*.md' }, arts)).state).toBe(
      'no artifact *.md on run R yet',
    );
    expect(queries).toEqual([{ query: { task: 'VM-1', limit: 200 } }, { query: { run: 'R', limit: 200 } }]);
  });

  it('polls on the given clock until reached or the deadline, reporting state changes', async () => {
    let clock = 0;
    const slept: number[] = [];
    const states: string[] = [];
    let polls = 0;
    const opts = {
      sleep: (ms: number) => {
        slept.push(ms);
        clock += ms;
        return Promise.resolve();
      },
      now: () => clock,
      onState: (s: string) => states.push(s),
    };
    const reached = await waitFor(
      { kind: 'job', id: 'J' },
      {
        ...opts,
        timeoutMs: 60_000,
        fetch: fetchOf({ getJob: () => ({ id: 'J', kind: 'gc', status: ++polls >= 3 ? 'succeeded' : 'running' }) }),
      },
    );
    expect(reached).toMatchObject({ outcome: 'reached', waited_ms: 2500 });
    expect(slept).toEqual([1000, 1500]);
    expect(states).toEqual(['job gc J running', 'job gc J succeeded']);

    slept.length = 0;
    clock = 0;
    const timeout = await waitFor(
      { kind: 'job', id: 'J' },
      { ...opts, timeoutMs: 4000, fetch: fetchOf({ getJob: { id: 'J', kind: 'gc', status: 'queued' } }) },
    );
    expect(timeout).toMatchObject({ outcome: 'timeout', state: 'job gc J queued', waited_ms: 4000 });
    expect(slept).toEqual([1000, 1500, 1500]);
  });

  it('a run step (VM-1769): the newest entry of the step decides; an ended run without it never gets it', async () => {
    expect([...RUN_WAIT_STEPS]).toEqual([...RUN_LOG_STEPS]);
    const at = (status: string, items: { seq: number; step: string; state: string; detail?: string }[]) =>
      fetchOf({ getRun: { id: 'R', status }, getRunLog: { run_id: 'R', items } });
    const push = { kind: 'run' as const, id: 'R', step: 'push' };
    expect(await checkWait(push, at('running', []))).toMatchObject({
      outcome: 'pending',
      state: 'run R running, no push step yet',
    });
    expect((await checkWait(push, at('running', [{ seq: 4, step: 'push', state: 'started' }]))).outcome).toBe(
      'pending',
    );
    const pushed = at('running', [
      { seq: 4, step: 'push', state: 'started' },
      { seq: 5, step: 'push', state: 'ok', detail: 'pushed vibem/run-r' },
    ]);
    expect(await checkWait(push, pushed)).toMatchObject({
      outcome: 'reached',
      state: 'run R running, step push ok: pushed vibem/run-r',
      item: { id: 'R', step: { seq: 5, state: 'ok' } },
    });
    expect((await checkWait(push, at('failed', [{ seq: 5, step: 'push', state: 'failed' }]))).outcome).toBe('never');
    expect((await checkWait(push, at('succeeded', []))).outcome).toBe('never');
    // The merge of an ended run comes after its end: keep waiting.
    const merge = { kind: 'run' as const, id: 'R', step: 'merge' };
    expect((await checkWait(merge, at('succeeded', [{ seq: 9, step: 'end', state: 'ok' }]))).outcome).toBe('pending');
    expect((await checkWait(merge, at('succeeded', [{ seq: 10, step: 'merge', state: 'warn' }]))).outcome).toBe(
      'reached',
    );
  });
});
