// vibem pause-point add/ls/rm (task VM-95) against a real test master.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  await vibem(['project', 'new', 'Pausing']);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'pausing' } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem pause-point (VM-95)', () => {
  it('adds after tasks with focus, lists, removes; usage errors', async () => {
    const a = /PAU-\d+/.exec((await vibem(['task', 'add', 'First'])).out)![0];
    const b = /PAU-\d+/.exec((await vibem(['task', 'add', 'Second'])).out)![0];
    const added = await vibem(['pause-point', 'add', '--after-task', `${a},${b}`, '--on', 'review', '--focus']);
    expect(added.code, added.err).toBe(0);
    expect(added.out).toMatch(new RegExp(`^added [0-9A-Z]{26} {2}pending {2}after ${a}, ${b} reach review {2}focus$`));
    const id = /[0-9A-Z]{26}/.exec(added.out)![0];
    expect((await vibem(['pause-point', 'ls'])).out).toContain(`${id}  pending  after ${a}, ${b} reach review`);
    const rm = await vibem(['pause-point', 'rm', id]);
    expect(rm.out).toBe(`removed pause point ${id}`);
    expect((await vibem(['pause-point', 'ls'])).out).not.toContain(id);
    expect((await vibem(['pause-point', 'add'])).code).toBe(2);
    expect((await vibem(['pause-point', 'add', '--after-task', a, '--on', 'soon'])).code).toBe(2);
    expect((await vibem(['pause-point', 'add', '--after-milestone', 'M7'])).code).not.toBe(0);
  });
});
