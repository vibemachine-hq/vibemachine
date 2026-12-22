// VM-2222 (core bug hunt 2026-12-22): a paused run cannot be resumed after a restart of its node agent. The container
// stays frozen and is re-adopted, but the pause is not in the adoption state: Resume finds nothing to do and answers
// "not paused", and reading the run's branch thaws it unasked. (A stop is not checked here: Docker itself resumes a
// paused container it sends a signal to.) Expected (SPEC §17.29): resume unpauses the container, a run the owner paused
// stays paused (VM-154); a Docker run "outlives a restart of its node agent" (SPEC §6.1 step 4, VM-1661).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerRunControl } from '../../../../packages/node/src/docker/run-control.js';
import { Containers, RUN, die, init, recorder, repo, run, text, until, world, type World } from './node-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

/** The real Docker control on an Engine API that knows one run container; it outlives the node process. */
function engine() {
  const docker = { state: 'running', calls: [] as string[] };
  const control = new DockerRunControl({
    json: ((method: string, path: string) => {
      if (method === 'GET')
        return Promise.resolve([{ Id: 'c1', Names: [`/vibem-run-${RUN.toLowerCase()}`], State: docker.state }]);
      const verb = path.split('/').pop()!;
      docker.calls.push(verb);
      docker.state = verb === 'pause' ? 'paused' : 'running';
      return Promise.resolve(undefined);
    }) as never,
    exec: () => Promise.resolve(''),
  });
  return { docker, control };
}

/** A run the owner paused; with `restart` its node process was replaced and re-adopted the frozen container. */
async function paused(restart: boolean) {
  const boxes = new Containers();
  const { docker, control } = engine();
  let ex = w.executor(boxes, { control });
  const rec = recorder();
  ex.attach(rec.channel);
  await ex.start(run({ repos: [repo] as never }));
  await until(() => boxes.boxes.size === 1, 5000, 'container');
  boxes.print('c1', init(), text('working'));
  await until(() => w.adoptState()?.lines === 2, 5000, 'adoption state');
  expect((await ex.control(RUN, { action: 'pause' })).paused_at).not.toBeNull();
  expect(docker.state).toBe('paused');
  if (restart) {
    die(ex, boxes);
    ex = w.executor(boxes, { control });
    ex.attach(recorder().channel);
    expect(await ex.adoptRuns()).toEqual([RUN]);
    await until(() => boxes.adopted.length === 1, 5000, 're-adopted');
  }
  return { ex, docker, boxes };
}

describe.each([
  ['control: the node process lives', false],
  ['the node process was restarted', true],
])('VM-2222 a paused run, %s', (_name, restart) => {
  it('Resume unpauses its container', async () => {
    const { ex, docker } = await paused(restart);
    // Until the re-adopted session is controllable (its handle is set a moment after `adopt`).
    let state: { paused_at: string | null } | undefined;
    await until(() => (void ex.control(RUN, { action: 'resume' }).then((s) => (state = s), () => {}), !!state));
    expect({ answered: state!.paused_at, container: docker.state }).toEqual({ answered: null, container: 'running' });
  });

  it('stays paused when its branch is read for the run page', async () => {
    const { ex, docker } = await paused(restart);
    let read = false;
    await until(() => (void ex.gitStatus(RUN).then(() => (read = true), () => {}), read));
    expect(docker.state).toBe('paused');
  });
});
