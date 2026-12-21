// Join failures name the URL, the cause and the next step (task VM-2196): fetch alone says only "fetch failed".
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { freeTestPort } from '../../master/test/ports.js';
import { describeJoinFailure, JoinError, joinFailureText, joinMaster, masterHttps } from './join.js';
import { nodeHello } from './hello.js';
import { nodeMain } from './main.js';

const MASTER = 'http://192.0.2.10:3100';

/** What undici's fetch throws: a TypeError "fetch failed" with the socket error as its cause. */
function fetchFailed(cause: object): TypeError {
  return new TypeError('fetch failed', { cause });
}

describe('describeJoinFailure (VM-2196)', () => {
  it.each([
    [fetchFailed({ code: 'ECONNREFUSED' }), 'refused', /192\.0\.2\.10:3100 refused/, /nothing listens/],
    [fetchFailed({ code: 'ENOTFOUND' }), 'dns', /does not resolve/, /IP address/],
    [fetchFailed({ code: 'EAI_AGAIN' }), 'dns', /does not resolve/, /DNS/],
    [fetchFailed({ code: 'UND_ERR_CONNECT_TIMEOUT' }), 'timeout', /did not answer in time/, /NAT/],
    [Object.assign(new Error('signal timed out'), { name: 'TimeoutError' }), 'timeout', /in time/, /routing/],
    [fetchFailed({ code: 'EHOSTUNREACH' }), 'unreachable', /no route/, /LAN, VPN/],
    // Happy eyeballs: undici nests the per-address errors in an AggregateError.
    [
      fetchFailed(new AggregateError([{ code: 'ECONNREFUSED' }, { code: 'ECONNREFUSED' }], 'x')),
      'refused',
      /refused/,
      /3100/,
    ],
    [fetchFailed({ code: 'ECONNRESET' }), 'reset', /closed the connection/, /proxy/],
    [
      Object.assign(new Error('write EPROTO C00C:error:wrong version number:x\n'), { code: 'EPROTO' }),
      'tls',
      /speaks plain http, not TLS$/,
      /CA pin/,
    ],
    [
      Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
      'tls',
      /TLS/,
      /VIBEM_JOIN_CA_SHA256/,
    ],
    [new JoinError(0, 'ca_mismatch', 'fingerprint differs'), 'ca_pin', /ca_mismatch/, /CA pin/],
    [new JoinError(401, 'unauthorized', 'invalid or expired join token'), 'token', /refused the join token/, /new one/],
    [new JoinError(409, 'conflict', 'name taken'), 'master', /answered 409/, /health/],
    [new Error('something odd'), 'unreachable', /something odd/, /reaches the master/],
  ] as const)('%s → %s', (err, cause, what, next) => {
    const f = describeJoinFailure(err, `${MASTER}/`);
    expect(f.cause).toBe(cause);
    expect(f.what).toMatch(what);
    expect(f.next).toMatch(next);
  });

  it('every network cause names the URL and VIBEM_PUBLIC_HOSTS, the reachability ones the health check', () => {
    for (const code of ['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'EHOSTUNREACH', 'ECONNRESET', 'EPROTO']) {
      const f = describeJoinFailure(fetchFailed({ code }), MASTER);
      expect(`${f.what} ${f.next}`, code).toContain('192.0.2.10');
      if (['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH'].includes(code)) {
        expect(f.next, code).toContain(`curl -sS ${MASTER}/api/v1/health`);
      }
      expect(f.next, code).toContain('VIBEM_PUBLIC_HOSTS');
    }
  });

  it('the printed text keeps "join failed: <code>" first and says whether the token is still good', () => {
    const pin = joinFailureText(new JoinError(0, 'ca_mismatch', 'fingerprint differs'), MASTER).split('\n');
    expect(pin[0]).toBe('vibem-node: join failed: ca_mismatch: fingerprint differs');
    expect(pin).toContain(`  master: ${MASTER}`);
    expect(pin.at(-1)).toMatch(/not used up/);
    const refused = joinFailureText(fetchFailed({ code: 'ECONNREFUSED' }), MASTER).split('\n');
    expect(refused[0]).toMatch(/^vibem-node: join failed: refused: 192\.0\.2\.10:3100 refused the connection/);
    expect(joinFailureText(new JoinError(401, 'unauthorized', 'expired'), MASTER)).not.toMatch(/not used up/);
    // https: the internal CA is not in the machine's trust store, so the reachability check skips verification.
    expect(describeJoinFailure(fetchFailed({ code: 'ECONNREFUSED' }), 'https://192.0.2.10:3100').next).toContain(
      'curl -sSk https://192.0.2.10:3100/api/v1/health',
    );
  });
});

describe('real sockets (VM-2196)', () => {
  it('a closed port is named refused by fetch and by the https client', async () => {
    const port = await freeTestPort();
    const url = `http://127.0.0.1:${port}`;
    const err = await joinMaster({ master: url, joinToken: 't', name: 'n', hello: nodeHello() }).catch((e) => e);
    expect(describeJoinFailure(err, url).cause).toBe('refused');
    const tlsErr = await masterHttps(`https://127.0.0.1:${port}/api/v1/health`).catch((e) => e);
    expect(describeJoinFailure(tlsErr, `https://127.0.0.1:${port}`).cause).toBe('refused');
  });

  it('`vibem-node join` prints the URL, the cause and the next step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vibem-join-fail-'));
    try {
      const port = await freeTestPort();
      const err: string[] = [];
      const io = {
        env: { VIBEM_NODE_CONFIG: join(dir, 'node.json'), VIBEM_NODE_DATA_DIR: join(dir, 'data') },
        out: () => undefined,
        err: (l: string) => err.push(l),
      };
      const code = await nodeMain(['join', '--master', `http://127.0.0.1:${port}`, '--token', 'x'], io);
      expect(code, err.join('\n')).toBe(1);
      const text = err.join('\n');
      expect(text).toMatch(`join failed: refused: 127.0.0.1:${port} refused the connection`);
      expect(text).toMatch(/next: nothing listens/);
      expect(text).toMatch(/VIBEM_PUBLIC_HOSTS/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
