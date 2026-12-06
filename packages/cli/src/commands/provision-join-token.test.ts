// `vibem provision join-token --out` (task VM-808): the script holding the single-use token goes to a 0600 file only;
// stdout (a controller's transcript) gets the path, node and expiry. `provision exec --file` runs it from there.
import { describe, expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';

const TOKEN = 'vbn_join_secret_0123456789';
const joinToken = {
  node_name: 'nas',
  expires_at: '2026-12-06T12:00:00.000Z',
  ca_fingerprint: 'sha256:ab',
  image: 'vibemachine:dev',
  script: `docker run -d -e VIBEM_JOIN_TOKEN=${TOKEN} vibemachine:dev`,
};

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

describe('vibem provision join-token --out (VM-808)', () => {
  it('writes the script to a 0600 file and keeps the token off stdout', async () => {
    const x = io(joinToken);
    expect(await main(['provision', 'join-token', 'P1', '--out', '/tmp/join.sh'], x)).toBe(0);
    expect(x.files.get('/tmp/join.sh')).toEqual({ content: `${joinToken.script}\n`, mode: 0o600 });
    const all = [...x.stdout, ...x.stderr].join('\n');
    expect(all).not.toContain(TOKEN);
    expect(x.stdout).toContain('wrote /tmp/join.sh (mode 0600, holds the single-use token)');
    expect(x.stdout).toContain('node nas, image vibemachine:dev, token expires 2026-12-06T12:00:00.000Z');
  });

  it('--json --out: the metadata and the file, no script', async () => {
    const x = io(joinToken);
    expect(await main(['provision', 'join-token', 'P1', '--out', 'j.sh', '--json'], x)).toBe(0);
    const out = JSON.parse(x.stdout.join('\n')) as Record<string, unknown>;
    expect(out).toEqual({
      node_name: 'nas',
      expires_at: joinToken.expires_at,
      ca_fingerprint: 'sha256:ab',
      image: 'vibemachine:dev',
      file: 'j.sh',
    });
  });

  it('provision exec --file sends the file as the script; script and --file together fail', async () => {
    const calls: { url: string; body: unknown }[] = [];
    const x = io(
      {
        ok: true,
        exit_code: 0,
        signal: null,
        error: null,
        stdout: 'ok\n',
        stderr: '',
        timed_out: false,
        truncated: false,
      },
      calls,
    );
    await x.writeFile('/tmp/join.sh', `${joinToken.script}\n`, 0o600);
    expect(await main(['provision', 'exec', 'P1', '--step', 's2', '--file', '/tmp/join.sh'], x)).toBe(0);
    expect(calls[0]!.body).toMatchObject({ command: { script: `${joinToken.script}\n` }, step: 's2' });
    expect(x.stdout).toEqual(['ok']);
    expect(await main(['provision', 'exec', 'P1', 'ls', '--file', '/tmp/join.sh'], io({}))).toBe(2);
    expect(await main(['provision', 'exec', 'P1'], io({}))).toBe(2);
  });
});
