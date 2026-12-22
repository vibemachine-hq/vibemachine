// VM-2222: `vibem inbox show` leaves out every HTML comment of an item's text, not only VibeMachine's own markers
// (shared format/markers.ts hideMarkers: /<!--[\s\S]*?-->/g), also the text between a quoted `<!--` and a later `-->`.
// Expected: the function's own comment and schemas/inbox.ts: only the machine markers `<!-- vibem-... -->` are hidden.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
});
afterAll(async () => {
  await m.close();
});

async function show(context: string): Promise<string> {
  const item = m.db.repos.inbox.create({ type: 'question', title: 'Which one?', context });
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  expect(await main(['inbox', 'show', item.id], io), io.stderr.join('\n')).toBe(0);
  return io.stdout.join('\n');
}

describe('VM-2222 inbox show and comments in an item', () => {
  it('control: the machine marker is hidden', async () => {
    const out = await show('Budget used up.\n\n<!-- vibem-budget:run|01M8A0000000000000000000AA| -->');
    expect(out).toContain('Budget used up.');
    expect(out).not.toContain('vibem-budget');
  });

  it('a comment the question is about stays', async () => {
    const out = await show('May I delete the line `<!-- prettier-ignore -->` in README.md?');
    expect(out).toContain('`<!-- prettier-ignore -->`');
  });

  it('the text between a quoted opening and closing mark stays', async () => {
    const out = await show('Files open with `<!--`. A: keep it. B: drop all 40 headers. They close with `-->`.');
    expect(out).toContain('B: drop all 40 headers');
  });
});
