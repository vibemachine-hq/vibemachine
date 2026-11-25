// CLI node commands (task 30): join token, a node that joins and heartbeats, visible in `vibem node ls|show`.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeAgent, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('vibem node', () => {
  it('token create, then ls/show show the joined node and its heartbeat', async () => {
    const created = await vibem(['node', 'token', 'create', '--name', 'pi', '--ttl', '600']);
    expect(created.code).toBe(0);
    const secret = created.out[1] as string;
    expect(created.out[2]).toMatch(/vibem-node join --master http:\/\/127\.0\.0\.1:\d+ --token/);
    expect((await vibem(['node', 'token', 'create', '--ttl', '5'])).code).toBe(2);

    const joined = await joinMaster({ master: m.url, joinToken: secret, name: 'pi-5', hello: nodeHello() });
    const agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello({ arch: 'arm64' }),
      heartbeat: () => ({ cpu: 7, ram: { total_mb: 8000, free_mb: 6000 }, temperature: 51.5 }),
    });
    agent.start();
    try {
      const end = Date.now() + 8000;
      let ls = await vibem(['node', 'ls']);
      while (!ls.out.join('\n').includes('cpu 7%') && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 25));
        ls = await vibem(['node', 'ls']);
      }
      expect(ls.out[0]).toMatch(
        /^pi-5 {2}ready {2}arm64 {2}cpu 7% {2}ram 6000\/8000MB free {2}51\.5°C {2}beat \d+s ago$/,
      );
      const show = await vibem(['node', 'show', 'pi-5']);
      expect(show.out).toContain('status: ready');
      expect(show.out).toContain('ram: 6000 of 8000 MB free');
      const json = await vibem(['node', 'ls', '--json']);
      expect((JSON.parse(json.out.join('\n')) as { items: { name: string }[] }).items[0]?.name).toBe('pi-5');
      expect((await vibem(['node', 'show', 'nope'])).code).toBe(1);
    } finally {
      agent.stop();
    }
  });
});
