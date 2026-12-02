// `vibem node logs <node> [-f] [--tail n] [--level l]` (task VM-470): the node agent's own log as the master kept it,
// and a live follow over the node channel that falls back to the stored lines when the node is not connected.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NodeAgent, NodeLogBuffer, joinMaster, nodeHello } from '../../node/src/index.js';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
let agent: NodeAgent | undefined;
const log = new NodeLogBuffer({ boot: 'boot-1' });

beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  agent?.stop();
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

async function until(check: () => boolean | Promise<boolean>, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 30));
  }
}

describe('vibem node logs (task VM-470)', () => {
  it('prints the stored lines with --tail and --level, follows with -f and falls back when the node is gone', async () => {
    const token = (await vibem(['node', 'token', 'create'])).out.join('\n').match(/vbm_\S+/)![0];
    const joined = await joinMaster({ master: m.url, joinToken: token, name: 'pi-5', hello: nodeHello() });
    const empty = await vibem(['node', 'logs', 'pi-5']);
    expect(empty).toMatchObject({ code: 0, out: [], err: ['no log lines from pi-5 yet'] });

    log.push('2026-12-02T10:00:00.000Z data dir /var/lib/vibemachine/node');
    log.push(`2026-12-02T10:00:01.000Z join token ${token} used`);
    log.push('2026-12-02T10:00:02.000Z image pull failed: no space left on device');
    log.push('2026-12-02T10:00:03.000Z state connected');
    agent = new NodeAgent({
      master: m.url,
      token: joined.token,
      hello: () => nodeHello(),
      heartbeat: () => ({ cpu: 1 }),
      nodeLog: log,
    });
    agent.start();
    await until(async () => (await vibem(['node', 'logs', 'pi-5'])).out.length === 4);

    const all = await vibem(['node', 'logs', 'pi-5']);
    expect(all.out).toEqual([
      '2026-12-02T10:00:00.000Z  INFO   data dir /var/lib/vibemachine/node',
      '2026-12-02T10:00:01.000Z  INFO   join token [REDACTED] used',
      '2026-12-02T10:00:02.000Z  ERROR  image pull failed: no space left on device',
      '2026-12-02T10:00:03.000Z  INFO   state connected',
    ]);
    expect((await vibem(['node', 'logs', 'pi-5', '--tail', '1'])).out).toEqual([
      '2026-12-02T10:00:03.000Z  INFO   state connected',
    ]);
    expect((await vibem(['node', 'logs', 'pi-5', '--level', 'warn'])).out).toEqual([
      '2026-12-02T10:00:02.000Z  ERROR  image pull failed: no space left on device',
    ]);
    const json = await vibem(['node', 'logs', 'pi-5', '--tail', '2', '--json']);
    expect(JSON.parse(json.out.join('\n'))).toMatchObject({
      node_name: 'pi-5',
      connected: true,
      live: true,
      live_reason: null,
      lines: [{ seq: 3, level: 'error' }, { seq: 4 }],
    });
    expect((await vibem(['node', 'logs', 'pi-5', '--level', 'debug'])).code).toBe(2);
    expect((await vibem(['node', 'logs', 'pi-5', '--tail', '501'])).code).toBe(2);
    expect((await vibem(['node', 'logs', 'pi-5', '-f', '--json'])).code).toBe(2);

    // -f: the last lines from the node, then new ones as they come, until the node goes away.
    const following = vibem(['node', 'logs', 'pi-5', '-f', '--tail', '1']);
    await until(() => log.followerCount === 1);
    log.push('2026-12-02T10:00:04.000Z heartbeat failed: socket hang up');
    log.push('2026-12-02T10:00:05.000Z live with Bearer abcdefghijklmnopqrstu');
    await new Promise((r) => setTimeout(r, 200));
    agent.stop();
    const followed = await following;
    expect(followed.code, followed.err.join('\n')).toBe(0);
    expect(followed.out).toEqual([
      '2026-12-02T10:00:03.000Z  INFO   state connected',
      '2026-12-02T10:00:04.000Z  ERROR  heartbeat failed: socket hang up',
      '2026-12-02T10:00:05.000Z  INFO   live with Bearer [REDACTED]',
    ]);
    expect(followed.err).toEqual(['the follow ended (the node disconnected or the master restarted)']);
    await until(() => log.followerCount === 0);

    // Disconnected: -f prints what the node sent last and why it is not following.
    await until(async () => {
      const r = await fetch(`${m.url}/api/v1/nodes/pi-5/logs`, { headers: { authorization: `Bearer ${m.owner}` } });
      return !((await r.json()) as { connected: boolean }).connected;
    });
    const offline = await vibem(['node', 'logs', 'pi-5', '-f', '--tail', '2']);
    expect(offline.code).toBe(0);
    // (The lines of the follow arrive with a heartbeat, so the last two depend on its timing.)
    expect(offline.out).toHaveLength(2);
    expect(offline.out[0]).toMatch(/^2026-12-02T10:00:0[2-4]\.000Z {2}ERROR /);
    expect(offline.err).toEqual([
      expect.stringMatching(/^not following: the node is not connected \(last lines received /),
    ]);
  }, 30_000);
});
