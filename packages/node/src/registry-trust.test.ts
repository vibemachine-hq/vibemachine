import { describe, expect, it } from 'vitest';
import { registryTrust, type TrustEngine } from './registry-trust.js';

function fakeEngine(exit = 0) {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const engine: TrustEngine = {
    json: <T>(method: string, path: string, body?: unknown) => {
      calls.push({ method, path, body });
      if (path === '/containers/create') return Promise.resolve({ Id: 'c1' } as T);
      if (path.endsWith('/wait')) return Promise.resolve({ StatusCode: exit } as T);
      return Promise.resolve(undefined as T);
    },
  };
  return { engine, calls };
}

describe('registryTrust (VM-292)', () => {
  it('writes the CA into certs.d/<host> through a helper container, once per host, and removes the helper', async () => {
    const { engine, calls } = fakeEngine();
    const trust = registryTrust({
      engine,
      ca: '-----BEGIN CERTIFICATE-----\nX\n-----END CERTIFICATE-----\n',
      image: 'vibemachine-run:latest',
    });
    await trust('10.0.1.5:3100');
    await trust('10.0.1.5:3100');
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      'POST /containers/create',
      'POST /containers/c1/start',
      'POST /containers/c1/wait',
      'DELETE /containers/c1?force=1',
    ]);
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
    await expect(trust('vm.example.com:3100')).rejects.toThrow(/exited with 1/);
  });
});
