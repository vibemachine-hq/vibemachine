// `vibem chat new` says which rights the chat has (VM-893): chat rights in its project; in the global controller's
// project not the global controller's.
import { describe, expect, it } from 'vitest';
import { main } from '../index.js';
import { fakeIO } from '../../test/io.js';

function io(internal: boolean, calls: string[] = []) {
  const run = { id: 'R1', project_id: 'P1', provider: 'claude', model: 'm', mode: 'chat', status: 'queued' };
  const fetch = (url: string) => {
    calls.push(url);
    const body = /\/chats$/.test(url) ? run : { id: 'P1', slug: 'p', internal };
    return Promise.resolve({
      status: 200,
      ok: true,
      statusText: 'OK',
      text: () => Promise.resolve(JSON.stringify(body)),
    });
  };
  return fakeIO({ env: { VIBEM_API: 'http://127.0.0.1:3100', VIBEM_TOKEN: 't' }, fetch: fetch as never });
}

describe('vibem chat new: the rights line (VM-893)', () => {
  it('a project chat has chat rights in its project', async () => {
    const x = io(false);
    expect(await main(['chat', 'new', '-p', 'p', 'hello'], x)).toBe(0);
    expect(x.stdout).toContain('rights: Chat rights in this project only (Settings › Permissions › Chats).');
  });

  it("a chat of the global controller's project is told it is not the global controller", async () => {
    const x = io(true);
    expect(await main(['chat', 'new', '-p', 'p', 'hello'], x)).toBe(0);
    expect(x.stdout.join('\n')).toMatch(/rights: Chat rights in the global controller's project only, not the global/);
  });

  it('--json prints the run only, without the extra lookup', async () => {
    const calls: string[] = [];
    const x = io(true, calls);
    expect(await main(['chat', 'new', '-p', 'p', 'hello', '--json'], x)).toBe(0);
    expect(JSON.parse(x.stdout.join('\n'))).toMatchObject({ id: 'R1' });
    expect(calls).toHaveLength(1);
  });
});
