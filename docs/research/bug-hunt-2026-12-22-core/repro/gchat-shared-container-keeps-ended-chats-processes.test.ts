/**
 * VM-2222: a global controller chat that goes to sleep, is refreshed or closed while another chat works leaves its
 * background processes (a dev server, a watcher started with nohup or setsid) running in the shared session container.
 * In a container of its own they end with it. Here nothing kills them, the memory limit shrinks without them, and the
 * resumed session is told they are gone.
 * Expected: SPEC §10 "Chats" (VM-2121): "a stop sends INT to the session's process and then KILL to every process of that
 * run id in the holder"; runs/wakeups.ts: "Background jobs from before the sleep are gone (their container stopped)".
 */
import { Duplex } from 'node:stream';
import type { RuntimeSpec } from '@vibem/shared';
import { describe, expect, it } from 'vitest';
import { DockerRuntime, SESSION_SIGNAL_SCRIPT } from '../../../../packages/node/src/docker/runtime.js';

const SESSIONS = '/var/lib/vibemachine/node/workspaces/p1/sessions';

/** Docker with two kinds of processes per session: the session itself (the exec) and one it left in the background. */
function fakeDocker() {
  const execs: { run: string; stream: Duplex; code: number | null }[] = [];
  const background = new Set<string>();
  const end = (e: (typeof execs)[number], code: number) => {
    e.code = code;
    e.stream.push(null);
  };
  let containers = 0;
  const engine = {
    json: (method: string, path: string) => {
      if (method === 'POST' && path.startsWith('/containers/create')) return Promise.resolve({ Id: `c${++containers}` });
      if (method === 'GET' && path.startsWith('/images/')) return Promise.resolve({ Config: { Entrypoint: ['/tini'] } });
      // The container is removed: everything in it ends.
      if (method === 'DELETE' && path.startsWith('/containers/c')) background.clear();
      return Promise.resolve(method === 'GET' ? [] : {});
    },
    execAttach: (_id: string, argv: readonly string[]) => {
      const run = argv[3]!;
      const stream = new Duplex({ read() {}, write: (_c, _e, cb) => cb() });
      execs.push({ run, stream, code: null });
      background.add(run);
      return Promise.resolve({ execId: run, stream });
    },
    execInspect: (id: string) => {
      const e = execs.find((x) => x.run === id)!;
      return Promise.resolve({ running: e.code === null, exitCode: e.code });
    },
    exec: (_id: string, argv: readonly string[]) => {
      if (argv[2] === SESSION_SIGNAL_SCRIPT) {
        const [run, signal] = [argv[4]!, argv[5]!];
        // The script: KILL goes to every process of the run id, INT to the session's own process only.
        if (signal === 'KILL') background.delete(run);
        const e = execs.find((x) => x.run === run && x.code === null);
        if (e) end(e, signal === 'KILL' ? 137 : 130);
      }
      return Promise.resolve('');
    },
    putArchive: () => Promise.resolve(),
  };
  return { engine, background, finish: (run: string) => end(execs.find((x) => x.run === run)!, 0) };
}
const spec = (runId: string): RuntimeSpec => ({
  runId,
  image: 'vibemachine-run:dev',
  argv: ['claude', '-p'],
  env: { VIBEM_RUN_ID: runId },
  cwd: `${SESSIONS}/${runId}/ws`,
  mounts: [{ source: `${SESSIONS}/${runId}/ws`, target: `${SESSIONS}/${runId}/ws`, readonly: false }],
  limits: { memoryMb: 1024, pids: 512 },
  share: { key: 'p1' },
});

describe('the background processes of a chat in the shared session container', () => {
  it('control: they end with the container when no other chat lives', async () => {
    const f = fakeDocker();
    const rt = new DockerRuntime({ engine: f.engine as never, selfContainer: null });
    const a = await rt.start(spec('01RUNA'));
    await a.stop(1_000);
    expect([...f.background]).toEqual([]);
  });

  for (const how of ['is stopped', 'ends by itself'] as const) {
    it(`they end when their chat's session ${how} while another chat works`, async () => {
      const f = fakeDocker();
      const rt = new DockerRuntime({ engine: f.engine as never, selfContainer: null });
      const a = await rt.start(spec('01RUNA'));
      await rt.start(spec('01RUNB'));
      if (how === 'is stopped') await a.stop(1_000);
      else {
        f.finish('01RUNA');
        await a.wait();
      }
      expect([...f.background]).toEqual(['01RUNB']);
    });
  }
});
