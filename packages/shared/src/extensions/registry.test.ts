import { describe, expect, it } from 'vitest';
import {
  FakeContextProvider,
  FakeIntegrationAdapter,
  FakeIntegrationStrategy,
  FakeNotificationChannel,
  FakeProviderAdapter,
  FakeRuntime,
  FakeTriggerSource,
  MemoryArtifactStore,
} from '../testing/index.js';
import { NoGitProvider } from './git.js';
import { EXTENSION_KINDS, ExtensionRegistry, satisfies, type ExtensionTypes } from './registry.js';

const fakes: { [K in keyof ExtensionTypes]: () => ExtensionTypes[K] } = {
  provider: () => new FakeProviderAdapter(),
  runtime: () => new FakeRuntime(),
  git: () => new NoGitProvider(),
  notification: () => new FakeNotificationChannel(),
  trigger: () => new FakeTriggerSource(),
  artifacts: () => new MemoryArtifactStore(),
  context: () => new FakeContextProvider(),
  integration: () => new FakeIntegrationStrategy(),
  adapter: () => new FakeIntegrationAdapter(),
};

describe('ExtensionRegistry', () => {
  it('every kind has an interface with a fake that registers and resolves', () => {
    const r = new ExtensionRegistry();
    for (const kind of EXTENSION_KINDS) {
      const impl = fakes[kind]();
      r.register(kind, impl as never);
      expect(r.get(kind, impl.name)).toBe(impl);
      expect(r.require(kind, impl.name)).toBe(impl);
      expect(r.names(kind)).toEqual([impl.name]);
    }
    expect(r.describe().map((d) => d.kind)).toEqual([...EXTENSION_KINDS]);
  });

  it('rejects duplicate names unless replace; built-ins never override registered implementations', () => {
    const r = new ExtensionRegistry();
    const mine = new FakeRuntime('docker');
    r.register('runtime', mine);
    expect(() => r.register('runtime', new FakeRuntime('docker'))).toThrow(/already registered/);
    r.registerBuiltin('runtime', new FakeRuntime('docker'));
    expect(r.get('runtime', 'docker')).toBe(mine);
    const other = new FakeRuntime('docker');
    r.register('runtime', other, { replace: true });
    expect(r.get('runtime', 'docker')).toBe(other);
    expect(r.describe('runtime')).toEqual([expect.objectContaining({ name: 'docker', builtin: false })]);
  });

  it('validates names and kinds; require lists what is registered', () => {
    const r = new ExtensionRegistry();
    expect(() => r.register('runtime', new FakeRuntime('Docker Host'))).toThrow(/invalid runtime name/);
    expect(() => r.register('nope' as 'runtime', new FakeRuntime())).toThrow(/unknown extension kind/);
    r.register('runtime', new FakeRuntime('docker'));
    r.register('runtime', new FakeRuntime('host'));
    expect(() => r.require('runtime', 'podman')).toThrow('unknown runtime "podman" (registered: docker, host)');
    expect(() => r.require('git', 'gitea')).toThrow('(registered: none)');
  });

  it('finds implementations by capability (flags, minimums, list membership)', () => {
    const r = new ExtensionRegistry();
    const small = new MemoryArtifactStore('small', 1024);
    const big = new MemoryArtifactStore('big', 1 << 30);
    r.register('artifacts', small).register('artifacts', big);
    expect(r.find('artifacts', { maxBytes: 1 << 20 })).toEqual([big]);
    expect(r.find('artifacts', { signedUrls: true })).toEqual([]);
    r.register('provider', new FakeProviderAdapter());
    expect(r.find('provider', { effortLevels: 'high', resume: true })).toHaveLength(1);
    expect(r.find('provider', { effortLevels: 'max' })).toHaveLength(0);
    expect(satisfies({ a: 'x' }, { a: 'x', b: undefined })).toBe(true);
  });
});

describe('fakes', () => {
  it('provider adapter + runtime play a scripted run end to end', async () => {
    const adapter = new FakeProviderAdapter();
    const runtime = new FakeRuntime().script({
      output: ['{"kind":"session","sessionId":"s1"}', 'plain prose about limits', '{"kind":"result","ok":true}'],
    });
    const cmd = adapter.command({ runId: 'r1', prompt: 'do it', model: 'm', effort: 'low', cwd: '/w' });
    const handle = await runtime.start({ runId: 'r1', argv: cmd.argv, env: cmd.env, cwd: '/w', labels: { a: 'b' } });
    const events = [];
    for await (const line of handle.output()) events.push(...adapter.parse(line));
    expect(events).toEqual([
      { kind: 'session', sessionId: 's1' },
      { kind: 'result', ok: true },
    ]);
    expect(await handle.wait()).toEqual({ exitCode: 0, killed: false });
    expect((await runtime.list())[0]).toMatchObject({ runId: 'r1', state: 'exited' });
  });

  it('a hanging run ends on stop; artifact store enforces its size cap and hashes content', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const h = await runtime.start({ runId: 'r', argv: [], env: {}, cwd: '/' });
    expect((await runtime.list())[0]?.state).toBe('running');
    expect(await h.stop(10)).toMatchObject({ signal: 'SIGINT' });
    const store = new MemoryArtifactStore('m', 4);
    const ok = await store.put({ key: 'r/a.txt', mime: 'text/plain', data: new TextEncoder().encode('abc') });
    expect(ok.sha256).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    await expect(store.put({ key: 'r/b', mime: 'x', data: new Uint8Array(5) })).rejects.toThrow(/larger/);
    expect(await store.delete(ok.storeRef)).toBe(true);
  });
});
