// Browser sessions on the node (task 165): start once per id, CDP readiness, labels and limits, persistent profiles,
// idle sweep and touch, exits, failures with the container output.
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FakeRuntime } from '@vibem/shared/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BROWSER_FORWARDER, BROWSER_TOKEN_HEADER, BrowserManager } from './browsers.js';
import { NodeDataDir } from './data-dir.js';

const ID = '01M8B0000000000000000000BR';
const P = '01M8P0000000000000000000PJ';
let tmp: string;
let data: NodeDataDir;
let t: number;

beforeEach(async () => {
  tmp = await mkdtemp(join(tmpdir(), 'vibem-browsers-'));
  data = new NodeDataDir(join(tmp, 'data'), { homes: [] });
  await data.init();
  t = 1_000_000;
});
afterEach(async () => rm(tmp, { recursive: true, force: true }));

const okFetch = (async () =>
  new Response(JSON.stringify({ Browser: 'HeadlessChrome/146.0.0.0' }), { status: 200 })) as typeof fetch;

function manager(runtime: FakeRuntime, extra: Partial<ConstructorParameters<typeof BrowserManager>[0]> = {}) {
  const tools: string[] = [];
  const m = new BrowserManager({
    runtime,
    image: 'vibemachine-run:test',
    dataDir: data,
    ensureTool: async (name) => void tools.push(name),
    resolve: async () => ({ host: '172.17.0.9', port: 9222 }),
    nodeId: 'NODE1',
    now: () => t,
    fetch: okFetch,
    ...extra,
  });
  return { m, tools };
}
const spec = (over = {}) => ({ id: ID, project_id: P, persistent: false, memory_mb: 1024, idle_minutes: 30, ...over });

describe('BrowserManager', () => {
  it('starts one labelled, memory-capped Chromium container per session once CDP answers', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const { m, tools } = manager(runtime);
    const [a, b] = await Promise.all([m.open(spec()), m.open(spec())]);
    expect(runtime.started).toHaveLength(1);
    expect(tools).toEqual(['playwright']);
    expect(a).toMatchObject({ id: ID, project_id: P, browser: 'HeadlessChrome/146.0.0.0', memory_mb: 1024 });
    expect(b).toEqual(a);
    const s = runtime.started[0]!;
    expect(s.runId).toBe(`browser-${ID}`);
    expect(s.limits?.memoryMb).toBe(1024);
    expect(s.labels).toMatchObject({ 'vibem.kind': 'browser', 'vibem.project': P, 'vibem.node': 'NODE1' });
    expect(s.argv.slice(0, 2)).toEqual(['node', '/tmp/vibem-browser.mjs']);
    expect(s.argv).toContain('--user-data-dir=/tmp/vibem-profile');
    expect(s.files?.['/tmp/vibem-browser.mjs']).toBe(BROWSER_FORWARDER);
    expect(s.mounts?.some((x) => x.target === '/vibem/profile')).toBe(false);
    expect(m.list()).toHaveLength(1);
  });

  it('a persistent session mounts the project profile read-write', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const { m } = manager(runtime);
    await m.open(spec({ persistent: true }));
    const s = runtime.started[0]!;
    expect(s.mounts).toContainEqual({
      source: join(data.path('browser-profiles'), P),
      target: '/vibem/profile',
      readonly: false,
    });
    expect(s.argv).toContain('--user-data-dir=/vibem/profile');
    expect((await stat(join(data.path('browser-profiles'), P))).mode & 0o777).toBe(0o700);
  });

  // Task 361 (security session 35): the DevTools forwarder listens unauthenticated on 0.0.0.0:9222 of the default
  // bridge, so any run container of another project drives the browser; with the project cache mounted read-write
  // it reads and writes that cache (downloads to /vibem/cache) — a browser needs neither the cache nor the account.
  it('does not mount the project cache read-write into a browser session (task 361)', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const { m } = manager(runtime);
    await m.open(spec({ persistent: true }));
    const s = runtime.started[0]!;
    expect(s.mounts?.filter((x) => !x.readonly && x.target !== '/vibem/profile')).toEqual([]);
  });

  it('mounts only the tools and nix read-only into a browser session (task 361)', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const { m } = manager(runtime);
    await m.open(spec());
    expect(runtime.started[0]!.mounts?.map((x) => [x.target, x.readonly])).toEqual([
      ['/vibem/tools', true],
      ['/nix', true],
    ]);
  });

  it('gives each session a token the forwarder requires; only the node resolver adds it (task 361)', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const seen: (Record<string, string> | undefined)[] = [];
    const fetchSpy = (async (_url: string, init?: RequestInit) => {
      seen.push(init?.headers as Record<string, string> | undefined);
      return okFetch(_url);
    }) as typeof fetch;
    const { m } = manager(runtime, { fetch: fetchSpy });
    await m.open(spec());
    const token = runtime.started[0]!.secretEnv?.VIBEM_BROWSER_TOKEN;
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    // Never in Docker Env, which container inspect shows to controllers (task 389).
    expect(JSON.stringify(runtime.started[0]!.env)).not.toContain(token!);
    expect(runtime.started[0]!.env).not.toHaveProperty('VIBEM_BROWSER_TOKEN');
    expect(seen[0]).toEqual({ [BROWSER_TOKEN_HEADER]: token });
    expect(await m.resolveTarget(`browser-${ID}`, 9222)).toEqual({
      host: '172.17.0.9',
      port: 9222,
      headers: { [BROWSER_TOKEN_HEADER]: token },
    });
    await expect(m.resolveTarget('browser-01M8B0000000000000000000ZZ', 9222)).rejects.toThrow(/no browser session/);
    // A second session gets its own token; a closed one is no longer resolvable.
    await m.open(spec({ id: '01M8B0000000000000000000B2' }));
    expect(runtime.started[1]!.secretEnv?.VIBEM_BROWSER_TOKEN).not.toBe(token);
    await m.close(ID);
    await expect(m.resolveTarget(`browser-${ID}`, 9222)).rejects.toThrow(/no browser session/);
  });

  it('closes idle sessions; CDP traffic (touch) keeps them; close and exit forget them', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const { m } = manager(runtime);
    await m.open(spec({ idle_minutes: 10 }));
    t += 9 * 60_000;
    m.touch(`browser-${ID}`);
    t += 9 * 60_000;
    expect(await m.sweep()).toEqual([]);
    expect(m.list()[0]!.last_used_at).toBe(new Date(1_000_000 + 9 * 60_000).toISOString());
    t += 2 * 60_000;
    expect(await m.sweep()).toEqual([ID]);
    expect(m.list()).toEqual([]);
    expect(await m.close(ID)).toEqual({ closed: false });
    // A browser that exits by itself disappears from the list.
    runtime.script({});
    await m.open(spec());
    await new Promise((r) => setTimeout(r, 10));
    expect(m.list()).toEqual([]);
  });

  it('attach (task 358): the project’s most recent session with its token header; held sessions do not idle out', async () => {
    const runtime = new FakeRuntime().script({ hang: true });
    const { m } = manager(runtime);
    expect(await m.attach(P)).toBeNull();
    await m.open(spec({ idle_minutes: 10 }));
    expect(await m.attach('01M8P0000000000000000000XX')).toBeNull();
    const a = (await m.attach(P))!;
    expect(a).toMatchObject({ id: ID, host: '172.17.0.9', port: 9222 });
    expect(a.header).toMatch(new RegExp(`^${BROWSER_TOKEN_HEADER}: [0-9a-f]{64}$`));
    t += 60 * 60_000;
    expect(await m.sweep()).toEqual([]);
    a.release();
    a.release(); // idempotent
    t += 9 * 60_000;
    expect(await m.sweep()).toEqual([]);
    t += 2 * 60_000;
    expect(await m.sweep()).toEqual([ID]);
  });

  it('fails with the container output when CDP never answers', async () => {
    const runtime = new FakeRuntime().script({ hang: true, output: ['chromium: cannot open display'] });
    const { m } = manager(runtime, {
      fetch: (async () => {
        throw new Error('connect ECONNREFUSED');
      }) as typeof fetch,
      readyMs: 50,
      now: Date.now,
    });
    await expect(m.open(spec())).rejects.toThrow(
      /did not answer CDP in time: connect ECONNREFUSED.*cannot open display/,
    );
    expect(m.list()).toEqual([]);
  });
});
