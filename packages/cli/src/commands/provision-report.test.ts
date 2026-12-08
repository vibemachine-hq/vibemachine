// `vibem provision exec --report` and `vibem provision join` (VM-867): one call per plan step, and the node-service
// step without the join token passing through the agent's shell.
import { describe, expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';

function io(body: object, calls: { url: string; body: unknown }[] = []) {
  const fetch = (url: string, init?: { body?: string }) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : undefined });
    return Promise.resolve({
      status: 200,
      ok: true,
      statusText: 'OK',
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  };
  return fakeIO({ env: { VIBEM_API: 'http://127.0.0.1:3100', VIBEM_TOKEN: 't' }, fetch: fetch as never });
}

const result = {
  ok: true,
  exit_code: 0,
  signal: null,
  error: null,
  stdout: 'installed\n',
  stderr: '',
  timed_out: false,
  truncated: false,
};

describe('vibem provision exec --report (VM-867)', () => {
  it('sends report and note and prints the step outcome', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const x = io({ ...result, step_status: 'done', step_note: 'docker 26' }, calls);
    expect(
      await main(
        ['provision', 'exec', 'P1', '--step', 's1', '--report', '--note', 'docker 26', 'apt-get', 'install'],
        x,
      ),
    ).toBe(0);
    expect(calls[0]!.url).toMatch(/\/provisions\/P1\/exec$/);
    expect(calls[0]!.body).toEqual({
      command: { script: 'apt-get install' },
      step: 's1',
      report: true,
      note: 'docker 26',
    });
    expect(x.stdout).toEqual(['installed']);
    expect(x.stderr).toContain('step s1: done — docker 26');
  });

  it('a failed command exits with its code; --report needs --step, --note needs --report', async () => {
    const x = io({
      ...result,
      ok: false,
      exit_code: 3,
      stdout: '',
      stderr: 'E: x\n',
      step_status: 'failed',
      step_note: 'exit 3: E: x',
    });
    expect(await main(['provision', 'exec', 'P1', '--step', 's1', '--report', 'false'], x)).toBe(3);
    expect(x.stderr).toContain('step s1: failed — exit 3: E: x');
    expect(await main(['provision', 'exec', 'P1', '--report', 'true'], io({}))).toBe(2);
    expect(await main(['provision', 'exec', 'P1', '--step', 's1', '--note', 'n', 'true'], io({}))).toBe(2);
  });
});

describe('vibem provision join (VM-867)', () => {
  const joined = {
    node_name: 'nas',
    node_id: '01M9B4WRWKDYC6MHB22ERZZGRF',
    connected: true,
    step_status: 'done',
    step_note: 'node nas connected',
    result: { ...result, stdout: 'node container started\n' },
  };

  it('asks the master to run the join in the step and says whether the node connected', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const x = io(joined, calls);
    expect(await main(['provision', 'join', 'P1', '--step', 's7', '--name', 'nas', '--wait', '60'], x)).toBe(0);
    expect(calls[0]!.url).toMatch(/\/provisions\/P1\/join$/);
    expect(calls[0]!.body).toEqual({ step: 's7', name: 'nas', wait_s: 60 });
    expect(x.stdout).toEqual(['node container started', 'node nas: connected; step s7: done — node nas connected']);
  });

  it('not connected yet: exit 1 with the note; --step is required', async () => {
    const x = io({
      ...joined,
      node_id: null,
      connected: false,
      step_status: 'running',
      step_note: 'check docker logs',
    });
    expect(await main(['provision', 'join', 'P1', '--step', 's7', '--wait', '0'], x)).toBe(1);
    expect(x.stdout).toContain('node nas: not joined; step s7: running — check docker logs');
    expect(await main(['provision', 'join', 'P1'], io({}))).toBe(2);
  });
});
