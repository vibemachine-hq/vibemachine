// Real Docker check of built-in browser sessions (task 165):
//   VIBEM_IT_DOCKER=1 pnpm vitest run packages/node/test/browsers.it.test.ts
// Needs the run image (VIBEM_IT_RUN_IMAGE, default vibemachine-run:latest) and an installed playwright node tool
// (VIBEM_IT_PLAYWRIGHT_TOOL, default ~/.local/share/vibemachine/node/tools/playwright), which is hard-linked into a
// throwaway data dir — nothing is downloaded. The browser container is memory-capped and removed.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readlink, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BrowserManager } from '../src/browsers.js';
import { NodeDataDir } from '../src/data-dir.js';
import { DockerEngine } from '../src/docker/engine.js';
import { DockerRuntime } from '../src/docker/runtime.js';
import { dockerTunnelResolver } from '../src/docker/tunnel-target.js';

const tool = process.env.VIBEM_IT_PLAYWRIGHT_TOOL ?? join(homedir(), '.local/share/vibemachine/node/tools/playwright');
const enabled = process.env.VIBEM_IT_DOCKER === '1' && existsSync(join(tool, 'current'));
const image = process.env.VIBEM_IT_RUN_IMAGE ?? 'vibemachine-run:latest';
const ID = `01BR${Math.random()
  .toString(36)
  .slice(2, 8)
  .toUpperCase()
  .replace(/[ILOU]/g, 'X')}`.padEnd(26, '0');
const P = '01M8P0000000000000000000PJ';
const user = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
let tmp: string;
let browsers: BrowserManager;

beforeAll(async () => {
  if (!enabled) return;
  tmp = await mkdtemp(join('/var/tmp', 'vibem-browser-it-'));
  const data = new NodeDataDir(join(tmp, 'data'), { homes: [] });
  await data.init();
  execFileSync('cp', ['-al', tool, join(data.path('tools'), 'playwright')]);
  await readlink(join(data.path('tools'), 'playwright', 'current'));
  browsers = new BrowserManager({
    runtime: new DockerRuntime(),
    image,
    dataDir: data,
    ensureTool: async () => undefined,
    resolve: dockerTunnelResolver(new DockerEngine({ timeoutMs: 10_000 })),
    user,
    nodeId: 'IT-NODE',
    readyMs: 60_000,
  });
});

afterAll(async () => {
  if (!enabled) return;
  await browsers.stopAll();
  execFileSync('docker', ['rm', '-f', `vibem-run-browser-${ID.toLowerCase()}`], { stdio: 'ignore' });
  await rm(tmp, { recursive: true, force: true });
});

/** One CDP command over a WebSocket. */
function cdp(url: string, headers: Record<string, string>) {
  // Node's WebSocket (undici) takes headers as a non-standard init option.
  const ws = new WebSocket(url, { headers } as unknown as string[]);
  let next = 0;
  const waiting = new Map<number, (v: unknown) => void>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: unknown };
    if (msg.id !== undefined) waiting.get(msg.id)?.(msg.error ? { error: msg.error } : msg.result);
  };
  const open = new Promise<void>((r, j) => {
    ws.onopen = () => r();
    ws.onerror = () => j(new Error('ws error'));
  });
  return {
    async send(method: string, params: object = {}): Promise<Record<string, unknown>> {
      await open;
      const id = ++next;
      const p = new Promise((r) => waiting.set(id, r));
      ws.send(JSON.stringify({ id, method, params }));
      return (await p) as Record<string, unknown>;
    },
    close: () => ws.close(),
  };
}

describe.skipIf(!enabled)('browser sessions in Docker (task 165)', () => {
  it('starts Chromium, serves CDP on the container address and drives a page; capped and labelled', async () => {
    const s = await browsers.open({ id: ID, project_id: P, persistent: false, memory_mb: 768, idle_minutes: 5 });
    expect(s.browser).toMatch(/Chrome/);
    const name = `vibem-run-browser-${ID.toLowerCase()}`;
    const inspect = JSON.parse(execFileSync('docker', ['inspect', name], { encoding: 'utf8' }))[0];
    expect(inspect.HostConfig.Memory).toBe(768 * 1024 * 1024);
    expect(inspect.Config.Labels).toMatchObject({ 'vibem.kind': 'browser', 'vibem.project': P });
    // Only the node's resolver knows the forwarder token (task 361).
    const { host, port, headers } = await browsers.resolveTarget(`browser-${ID}`, 9222);
    // ... and container inspect does not reveal it (task 389: it travels over stdin, not Docker Env).
    const token = headers?.['x-vibem-browser-token'];
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(inspect)).not.toContain(token!);
    // (No host-side fetch without the token here: undici would reuse the readiness probe's authorised keep-alive
    // connection of this same process.)
    // Another container on the default bridge (e.g. a run of another project) is refused too.
    const probe = execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'bridge',
        '--memory',
        '128m',
        '--name',
        `vibem-test-browser-probe-${ID.toLowerCase()}`,
        image,
        'node',
        '-e',
        `fetch('http://${host}:${port}/json/version').then((r) => console.log(r.status), (e) => console.log('ERR', e.message))`,
      ],
      { encoding: 'utf8' },
    ).trim();
    expect(probe).toBe('403');
    // No project cache or other writable mount besides a persistent profile.
    expect(inspect.Mounts.filter((m: { RW: boolean }) => m.RW)).toEqual([]);
    const targets = (await (await fetch(`http://${host}:${port}/json/list`, { headers })).json()) as {
      type: string;
      webSocketDebuggerUrl: string;
    }[];
    const page = targets.find((x) => x.type === 'page')!;
    const c = cdp(page.webSocketDebuggerUrl, headers ?? {});
    await c.send('Page.enable');
    await c.send('Page.navigate', {
      url: 'data:text/html,<title>vibem</title><button onclick="document.title=\'clicked\'">go</button>',
    });
    await new Promise((r) => setTimeout(r, 500));
    await c.send('Runtime.evaluate', { expression: "document.querySelector('button').click()" });
    const title = await c.send('Runtime.evaluate', { expression: 'document.title', returnByValue: true });
    expect((title.result as { value: string }).value).toBe('clicked');
    c.close();
    expect(await browsers.close(ID)).toEqual({ closed: true });
    expect(() => execFileSync('docker', ['inspect', name], { stdio: 'ignore' })).toThrow();
  }, 120_000);
});
