// VM-2222: since the stdin relay (VM-1673) a Docker session the node restarts inside the same run gets no input at all.
// `stdin.eof`, written when the first process's input ended, stays in the run's io dir; the restart reuses
// `launched.spec` (runs.ts, steer continuation and interrupted resume) without preparing the dir again, so FifoInput is
// born "ended", drops the message, and the relay gives the new CLI EOF at once.
// Expected (SPEC §17.29, VM-527): the resumed process gets "the queued messages as its stdin, live input open again";
// the same for a session interrupted mid tool use, which is resumed with a note (VM-1774).
// What stands in for production: the "container" is a local process with DockerRuntime's own command and input
// (relayArgv, withRelayInput); the first test checks that the real container body of the restart mounts the same dir.
// The real Claude CLI (2.1.354, run offline) prints nothing and exits 0 when `--resume` gets an input that is over.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Runtime, RuntimeExit, RuntimeHandle, RuntimeSpec } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerRuntime, withRelayInput } from '../../../../packages/node/src/docker/runtime.js';
import { RUN_STDIN_DIR } from '../../../../packages/node/src/runs.js';
import { STDIN_EOF, relayArgv } from '../../../../packages/node/src/stdin-relay.js';
import { RUN, init, recorder, result, run, text, until, world, type World } from './node-harness.js';

let w: World;
beforeEach(async () => {
  w = await world();
});
afterEach(() => w.close());

/**
 * What DockerRuntime.startCreated does with a spec, the "container" being a local process: with a stdin relay the
 * command runs behind relayArgv and the node writes through withRelayInput, else over a plain stdin pipe.
 */
class LocalDocker implements Runtime {
  readonly name = 'docker';
  readonly capabilities = {
    isolation: 'container' as const,
    resourceLimits: true,
    networkPolicy: true,
    gpu: false,
    inspect: true,
  };
  readonly started: RuntimeSpec[] = [];
  /** Whether the io dir held the end marker when each process started. */
  readonly endedBefore: boolean[] = [];
  /** The stand-in CLI of each start: a shell script. */
  constructor(private readonly clis: string[]) {}
  start(spec: RuntimeSpec): Promise<RuntimeHandle> {
    this.started.push(spec);
    this.endedBefore.push(!!spec.stdinRelay && existsSync(join(spec.stdinRelay.dir, STDIN_EOF)));
    const cli = ['/bin/sh', '-c', this.clis[this.started.length - 1]!];
    const relay = spec.stdinRelay;
    const [cmd, ...args] = relay ? relayArgv(relay.dir, cli) : cli;
    const child = spawn(cmd!, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    const lines = createInterface({ input: child.stdout });
    const exit = new Promise<RuntimeExit>((r) =>
      child.on('close', (code) => r({ exitCode: code ?? 137, killed: code === null })),
    );
    const handle: RuntimeHandle = {
      id: `c${this.started.length}`,
      output: () => lines,
      wait: () => exit,
      stop: () => {
        child.kill('SIGKILL');
        return exit;
      },
      exec: () => Promise.resolve(''),
    };
    if (relay) {
      child.stdin.end();
      return Promise.resolve(withRelayInput(handle, relay.dir, spec));
    }
    child.stdin.on('error', () => undefined);
    if (spec.stdin) child.stdin.write(spec.stdin);
    return Promise.resolve({
      ...handle,
      write: (d: string) => child.stdin.write(d) !== undefined,
      endInput: () => child.stdin.end(),
    });
  }
  list = () => Promise.resolve([]);
}

const print = (...lines: string[]) => lines.map((l) => `printf '%s\\n' '${l}'`).join('\n');

/** First process: takes the prompt, ends its turn, keeps working after EOF until `go` exists. Second: saves its stdin. */
async function steeredAfterInputClosed(stdinRelay: boolean) {
  const go = join(w.tmp, 'go');
  const got = join(w.tmp, 'second-stdin');
  const rt = new LocalDocker([
    [
      'read -r prompt',
      print(init(), result('e2e started')),
      'cat >/dev/null', // stdin closes at the result
      print(text('input closed, still working')),
      `while [ ! -e '${go}' ]; do sleep 0.02; done`,
    ].join('\n'),
    // Claude `--resume` in stream-json input mode: one line in, one turn out; EOF without a line = nothing to do.
    [
      `if read -r line; then printf '%s\\n' "$line" >'${got}'`,
      print(init(), result('did it')),
      `else : >'${got}'; fi`,
      'exit 0',
    ].join('\n'),
  ]);
  const ex = w.executor(rt, { stdinRelay });
  const rec = recorder();
  ex.attach(rec.channel);
  await ex.start(run());
  await until(() => rec.lines.some((l) => l.includes('still working')), 10_000, 'input of the first process closed');
  expect(await ex.steer(RUN, 'do VM-515 then end', 'owner')).toEqual({ delivered: false, queued: true });
  writeFileSync(go, '');
  await until(() => rec.exits.length === 1, 10_000, 'run.exit');
  return { rt, rec, stdin: existsSync(got) ? readFileSync(got, 'utf8') : null };
}

/** First process: takes the prompt, ends its turn (stdin closes), then its next turn ends mid tool use (exit 1). */
async function interruptedAfterInputClosed(stdinRelay: boolean) {
  const got = join(w.tmp, 'second-stdin');
  const cut = JSON.stringify({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    stop_reason: 'tool_use',
    session_id: 'S1',
    errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use'],
  });
  const rt = new LocalDocker([
    [
      'read -r prompt',
      print(init(), result('started')),
      'cat >/dev/null',
      print(text('a job ended'), cut),
      'exit 1',
    ].join('\n'),
    [
      `if read -r line; then printf '%s\\n' "$line" >'${got}'`,
      print(init(), result('done')),
      `else : >'${got}'; fi`,
      'exit 0',
    ].join('\n'),
  ]);
  const ex = w.executor(rt, { stdinRelay });
  const rec = recorder();
  ex.attach(rec.channel);
  await ex.start(run());
  await until(() => rec.exits.length === 1, 10_000, 'run.exit');
  return { rt, rec, stdin: existsSync(got) ? readFileSync(got, 'utf8') : null };
}

describe('VM-2222 a session resumed inside its run with the stdin relay', () => {
  it('production: the restarted container mounts the same io dir and reads its input through the relay', async () => {
    const { rt } = await steeredAfterInputClosed(true);
    const bodies = rt.started.map(
      (spec) =>
        new DockerRuntime().createBody(spec) as {
          Cmd: string[];
          HostConfig: { Mounts: { Source: string; Target: string; ReadOnly: boolean }[] };
        },
    );
    const io = bodies.map((b) => b.HostConfig.Mounts.find((m) => m.Target === RUN_STDIN_DIR));
    expect(io[0]).toMatchObject({ Source: rt.started[0]!.stdinRelay!.dir, ReadOnly: false });
    expect(io[1]).toEqual(io[0]);
    for (const b of bodies) expect(b.Cmd.slice(0, 5)).toEqual(relayArgv(RUN_STDIN_DIR, []));
  });

  it('control (passes): without the relay the resumed session reads the queued steer', async () => {
    const { rt, stdin, rec } = await steeredAfterInputClosed(false);
    expect(rt.started).toHaveLength(2);
    expect(rt.started[1]!.stdinRelay).toBeUndefined();
    expect(stdin).toContain('do VM-515 then end');
    expect(rec.exits[0]).toMatchObject({ outcome: 'succeeded' });
  });

  it('with the relay (default for Docker on Linux) the resumed session reads the queued steer', async () => {
    const { rt, stdin, rec } = await steeredAfterInputClosed(true);
    expect(rt.started).toHaveLength(2);
    expect(rt.started[1]!.stdinRelay).toBeDefined();
    // The node said it delivers it …
    expect(rec.steps.some((s) => /resuming the session for 1 steer message/.test(s.detail ?? ''))).toBe(true);
    // … so the CLI must read it, not find an input that is over.
    expect({ stdin, endedBefore: rt.endedBefore, outcome: rec.exits[0]!.outcome }).toEqual({
      stdin: expect.stringContaining('do VM-515 then end'),
      endedBefore: [false, false],
      outcome: 'succeeded',
    });
  });

  it('control (passes): without the relay an interrupted session reads the note it is resumed with', async () => {
    const { stdin, rec } = await interruptedAfterInputClosed(false);
    expect(stdin).toContain('interrupted in the middle of a tool call');
    expect(rec.exits[0]).toMatchObject({ outcome: 'succeeded' });
  });

  it('with the relay an interrupted session whose input had closed reads the note it is resumed with', async () => {
    const { stdin, rec } = await interruptedAfterInputClosed(true);
    expect({ stdin, outcome: rec.exits[0]!.outcome, reason: rec.exits[0]!.reason }).toEqual({
      stdin: expect.stringContaining('interrupted in the middle of a tool call'),
      outcome: 'succeeded',
      reason: 'agent finished',
    });
  });
});
