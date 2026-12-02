import { describe, expect, it } from 'vitest';
import { runRegistryTest, type RegistryDocker } from './registry-test.js';

const input = {
  registry: 'gitea.example.com',
  image: 'gitea.example.com/vibemachine/vibem-registry-test:latest',
  username: 'vibem',
  password: 's3cret-token',
};

/** A docker that answers by the first argument; records every call. */
function fakeDocker(answers: Partial<Record<string, { code: number; out: string }>>) {
  const calls: { args: string[]; stdin?: string | undefined; configDir: string }[] = [];
  const docker: RegistryDocker = {
    run: (args, opts) => {
      calls.push({ args, stdin: opts.stdin, configDir: opts.configDir });
      return Promise.resolve(answers[args[0]!] ?? { code: 0, out: '' });
    },
  };
  return { docker, calls };
}

describe('registry test on the node (task VM-206)', () => {
  it('ok: login with the password on stdin, push, local copy removed, pull; logs out of a throwaway config', async () => {
    const { docker, calls } = fakeDocker({});
    const r = await runRegistryTest(input, docker);
    expect(r.verdict).toBe('ok');
    expect(r.steps.map((s) => [s.step, s.status])).toEqual([
      ['login', 'ok'],
      ['push', 'ok'],
      ['pull', 'ok'],
    ]);
    const login = calls.find((c) => c.args[0] === 'login')!;
    expect(login.args).not.toContain(input.password);
    expect(login.stdin).toBe(`${input.password}\n`);
    expect(calls.map((c) => c.args[0])).toEqual(['login', 'build', 'push', 'image', 'pull', 'image', 'logout']);
    expect(new Set(calls.map((c) => c.configDir)).size).toBe(1);
  });

  it('login failed, unreachable, push denied — the password never appears in an error', async () => {
    const login = await runRegistryTest(
      input,
      fakeDocker({ login: { code: 1, out: `Error: unauthorized: bad credentials for s3cret-token` } }).docker,
    );
    expect(login.verdict).toBe('login_failed');
    expect(login.steps.map((s) => s.status)).toEqual(['failed', 'skipped', 'skipped']);
    expect(login.steps[0]!.error).not.toContain('s3cret-token');

    const down = await runRegistryTest(
      input,
      fakeDocker({
        login: {
          code: 1,
          out: 'Get "https://gitea.example.com/v2/": dial tcp: lookup gitea.example.com: no such host',
        },
      }).docker,
    );
    expect(down.verdict).toBe('unreachable');

    const denied = await runRegistryTest(
      input,
      fakeDocker({ push: { code: 1, out: 'denied: requested access to the resource is denied' } }).docker,
    );
    expect(denied.verdict).toBe('push_denied');
    expect(denied.steps.map((s) => s.status)).toEqual(['ok', 'failed', 'skipped']);
  });

  it('a plain-HTTP registry the daemon refuses is insecure_registry, not a generic failure (VM-291)', async () => {
    const http = await runRegistryTest(
      { ...input, registry: '10.0.1.5:3000', image: '10.0.1.5:3000/vibemachine/vibem-registry-test:latest' },
      fakeDocker({
        login: {
          code: 1,
          out: 'Error response from daemon: Get "https://10.0.1.5:3000/v2/": http: server gave HTTP response to HTTPS client',
        },
      }).docker,
    );
    expect(http.verdict).toBe('insecure_registry');
    expect(http.steps.map((s) => s.status)).toEqual(['failed', 'skipped', 'skipped']);
  });

  it("a login refused for the master's CA names the certs.d file to create (VM-451)", async () => {
    const res = await runRegistryTest(
      { ...input, registry: '10.0.1.5:3100', image: '10.0.1.5:3100/vibemachine/vibem-registry-test:latest' },
      fakeDocker({
        login: {
          code: 1,
          out: 'Error response from daemon: Get "https://10.0.1.5:3100/v2/": tls: failed to verify certificate: x509: certificate signed by unknown authority',
        },
      }).docker,
    );
    expect(res.steps[0]!.error).toMatch(/x509: .* \/etc\/docker\/certs\.d\/10\.0\.1\.5:3100\/ca\.crt/);
  });
});
