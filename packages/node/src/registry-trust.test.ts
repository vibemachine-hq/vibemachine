import { describe, expect, it } from 'vitest';
import { registryTrust, untrustedHint, type TrustEngine } from './registry-trust.js';

function fakeEngine(exit = 0, self: { Image?: string } | null = null) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const engine: TrustEngine = {
    json: <T>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (path.startsWith('/containers/') && path.endsWith('/json')) {
        return self ? Promise.resolve(self as T) : Promise.reject(new Error('404 no such container'));
      }
      if (path === '/containers/create') return Promise.resolve({ Id: 'c1' } as T);
      if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: exit } as T);
      return Promise.resolve(undefined as T);
    },
  };
  return { engine, calls };
}

describe('registryTrust (VM-292)', () => {
  it('writes the CA into certs.d/<host> through a helper container each time (VM-451: no cache), and removes the helper', async () => {
    const { engine, calls } = fakeEngine();
    const trust = registryTrust({
      engine,
      ca: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n',
      image: 'vibemachine-run:latest',
    });
    await trust('10.0.1.5:3100');
    await trust('10.0.1.5:3100');
    const once = [
      'POST /containers/create',
      'POST /containers/c1/start',
      'POST /containers/c1/wait',
      'DELETE /containers/c1?force=1&v=1', // its anonymous /data volume too (VM-1397)
    ];
    // Again on the second call: a removed certs.d directory comes back (the script keeps an unchanged file).
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([...once, ...once]);
    const body = calls[0]!.body as {
      Cmd: string[];
      Env: string[];
      User: string;
      HostConfig: { Binds: string[]; Memory: number; NetworkMode: string };
    };
    expect(body.Cmd.at(-1)).toBe('10.0.1.5:3100');
    expect(body.Env[0]).toMatch(/^CA=-----BEGIN CERTIFICATE-----/);
    expect(body.User).toBe('0:0');
    expect(body.HostConfig).toEqual({
      Binds: ['/etc/docker/certs.d:/certs'],
      Memory: 32 * 1024 * 1024,
      NetworkMode: 'none',
    });
  });

  it('refuses hosts that could leave the directory; a failing helper is an error and is retried next time', async () => {
    const { engine } = fakeEngine(1);
    const trust = registryTrust({ engine, ca: 'pem', image: 'img' });
    await expect(trust('../etc')).rejects.toThrow(/not a registry host/);
    await expect(trust('a/b:1')).rejects.toThrow(/not a registry host/);
    await expect(trust('vm.example.com:3100')).rejects.toThrow(
      /exited with 1; save the master's CA as \/etc\/docker\/certs\.d\/vm\.example\.com:3100\/ca\.crt by hand/,
    );
  });

  it("runs the helper from the node's own image (VM-451): a fresh machine has no run image", async () => {
    const { engine, calls } = fakeEngine(0, { Image: 'sha256:abc' });
    const trust = registryTrust({ engine, ca: 'pem', image: 'vibemachine-run:latest', selfContainer: 'f00d' });
    await trust('10.0.1.5:3100');
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/containers/f00d/json' });
    expect((calls[1]!.body as { Image: string }).Image).toBe('sha256:abc');
  });

  it('falls back to the configured image when its own container cannot be read, or outside a container', async () => {
    for (const selfContainer of ['gone', null]) {
      const { engine, calls } = fakeEngine();
      await registryTrust({ engine, ca: 'pem', image: 'vibemachine-run:latest', selfContainer })('10.0.1.5:3100');
      const create = calls.find((c) => c.path === '/containers/create')!;
      expect((create.body as { Image: string }).Image).toBe('vibemachine-run:latest');
    }
  });
});

describe('untrustedHint (VM-451)', () => {
  it('names the certs.d file for certificate errors only', () => {
    const out =
      'Error response from daemon: Get "https://10.0.1.5:3100/v2/": tls: failed to verify certificate: ' +
      'x509: certificate signed by unknown authority';
    expect(untrustedHint(out, '10.0.1.5:3100')).toMatch(/\/etc\/docker\/certs\.d\/10\.0\.1\.5:3100\/ca\.crt/);
    expect(untrustedHint('unauthorized: authentication required', '10.0.1.5:3100')).toBe('');
  });
});
