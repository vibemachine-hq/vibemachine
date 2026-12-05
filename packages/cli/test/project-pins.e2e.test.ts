// `vibem project pins|pin|unpin` (SPEC §17.39; CLI task VM-40) over GET/PATCH /preferences.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { placePin } from '../src/commands/project-pins.js';
import { fakeIO, type FakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  for (const [slug, name] of [
    ['shop', 'Shop'],
    ['blog', 'Blog'],
    ['docs', 'Docs'],
  ] as const)
    m.db.repos.projects.create({ slug, name });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], io: FakeIO = fakeIO()) {
  Object.assign(io, { env: { ...io.env, VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  io.stdout.length = 0;
  io.stderr.length = 0;
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr };
}

describe('placePin', () => {
  it('appends, inserts at a 1-based position, moves an already pinned id, clamps', () => {
    expect(placePin(['a', 'b'], 'c')).toEqual(['a', 'b', 'c']);
    expect(placePin(['a', 'b'], 'c', 1)).toEqual(['c', 'a', 'b']);
    expect(placePin(['a', 'b', 'c'], 'c', 2)).toEqual(['a', 'c', 'b']);
    expect(placePin(['a', 'b'], 'a', 99)).toEqual(['b', 'a']);
  });
});

describe('vibem project pin (VM-40)', () => {
  it('pins in order, moves with --at, refuses a bad position, unpins; the sidebar list follows', async () => {
    expect((await vibem(['project', 'pins'])).out).toEqual(['no pinned projects']);
    expect((await vibem(['project', 'pin', 'shop'])).code).toBe(0);
    const two = await vibem(['project', 'pin', 'blog']);
    expect(two.code, two.err.join('\n')).toBe(0);
    expect(two.out.map((l) => l.trim().split(/\s+/).slice(0, 2).join(' '))).toEqual(['1 shop', '2 blog']);
    expect((await vibem(['project', 'pin', 'shop'])).out[0]).toBe('shop is already pinned (#1); --at <n> moves it');
    await vibem(['project', 'pin', 'docs', '--at', '1']);
    await vibem(['project', 'pin', 'shop', '--at', '3']);
    const ids = (slug: string) => m.db.repos.projects.getBySlug(slug)!.id;
    const json = await vibem(['project', 'pins', '--json']);
    expect(JSON.parse(json.out.join('\n')).pinned_projects).toEqual([ids('docs'), ids('blog'), ids('shop')]);
    expect((await vibem(['project', 'pin', 'docs', '--at', '0'])).code).not.toBe(0);
    expect((await vibem(['project', 'unpin', 'blog'])).out.map((l) => l.trim().split(/\s+/)[1])).toEqual([
      'docs',
      'shop',
    ]);
    expect((await vibem(['project', 'unpin', 'blog'])).out[0]).toBe('blog is not pinned');
    expect((await vibem(['project', 'pin', 'nope'])).code).not.toBe(0);
  });
});
