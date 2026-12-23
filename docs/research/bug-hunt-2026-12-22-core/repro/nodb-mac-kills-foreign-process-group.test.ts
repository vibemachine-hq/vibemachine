// VM-2222 (core bug hunt 2026-12-22): on a Mac a restarted node kills a process group that is not its own. The state file
// of a host session keeps only the group's number; after a reboot (or a long stop of the node) that number can belong to
// somebody else's program, and reapOrphans()/killLeftover() send it SIGKILL. Expected: "never stop ... services ...
// VibeMachine did not start" (CLAUDE.md rule 1); reapOrphans kills "sessions of runs that are not active", i.e. its own.
// The state file is the one start() writes, so whatever a fix records about the session's process is in it; only the
// number is changed to that of a program started a second or more later, as if the system had given it out again.
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DarwinHostRuntime, darwinCommands } from '../../../../packages/node/src/host/darwin.js';

const FILE = 'vibem-run-r1.json';
let dir: string;
let first: DarwinHostRuntime;
let foreign: ChildProcess | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vibem-nodb-'));
  first = runtime('first');
  foreign = undefined;
});
afterEach(async () => {
  foreign?.kill('SIGKILL');
  await first.reapOrphans(new Set());
  rmSync(dir, { recursive: true, force: true });
});

const runtime = (name: string) =>
  new DarwinHostRuntime({
    stateDir: join(dir, name),
    root: false,
    sandbox: false,
    sudoersDir: join(dir, 'sudoers.d'),
    commands: darwinCommands(),
  });

/** A session of the node before the restart; returns its state file and its process group number. */
async function session() {
  await first.start({ runId: 'R1', image: 'host', argv: ['sleep', '60'], env: {}, cwd: '/' });
  const state = JSON.parse(readFileSync(join(dir, 'first', 'units', FILE), 'utf8')) as { pgid: number };
  return state;
}

/** The state dir the restarted node finds. */
function leave(state: object) {
  mkdirSync(join(dir, 'second', 'units'), { recursive: true });
  writeFileSync(join(dir, 'second', 'units', FILE), JSON.stringify(state));
}

/** Somebody else's program, started in a later second than the session (process start times count in seconds). */
async function foreignProgram() {
  const second = Math.floor(Date.now() / 1000);
  while (Math.floor(Date.now() / 1000) <= second + 1) await new Promise((r) => setTimeout(r, 20));
  foreign = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  return foreign.pid!;
}

const alive = (pgid: number) => {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch {
    return false;
  }
};
/** Whether the group still lives half a second after the reaping (a killed one is gone within milliseconds). */
const lives = async (pgid: number) => {
  const end = Date.now() + 500;
  while (alive(pgid) && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return alive(pgid);
};

it('control: the reaping after a node start ends the session the node left behind', async () => {
  const state = await session();
  leave(state);
  await runtime('second').reapOrphans(new Set());
  expect(await lives(state.pgid)).toBe(false);
});

it('it leaves a foreign process group with a reused number alone', async () => {
  const state = await session();
  leave({ ...state, pgid: await foreignProgram() });
  await runtime('second').reapOrphans(new Set());
  expect(await lives(foreign!.pid!)).toBe(true);
});

it('so does a new session of the same run', async () => {
  const state = await session();
  leave({ ...state, pgid: await foreignProgram() });
  const h = await runtime('second').start({ runId: 'R1', image: 'host', argv: ['true'], env: {}, cwd: '/' });
  await h.wait();
  expect(await lives(foreign!.pid!)).toBe(true);
});
