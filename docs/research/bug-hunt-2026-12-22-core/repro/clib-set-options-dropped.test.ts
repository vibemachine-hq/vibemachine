// VM-2222: options that a command accepts and then drops without a word:
//  1. `vibem usage --group-by project --account a` (also --provider, --model): the breakdown is of all accounts, shown as
//     if it were filtered;
//  2. `vibem schedule set <id> --cron … --title …` and `vibem automation set <id> --enable --title …`: without --do the
//     options of the action are not sent, although the command says it changed the schedule;
//  3. the same for an option of another action (`--do inbox … --priority 1`) and for `usage --kind work` without --group-by.
// Expected: the option works, or the command refuses it (exit 2) or says on stderr that it is ignored, as VM-1768 made
// the rule for options without effect (packages/cli/src/command.ts "Accepted and ignored").
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';
import type { FetchLike } from '../../../../packages/shared/src/index.js';

let m: TestMaster;
const requests: string[] = [];
beforeAll(async () => {
  m = await startTestMaster();
  m.db.repos.projects.create({ slug: 'shop', name: 'Shop' });
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[]) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, VIBEM_PROJECT: 'shop' },
    fetch: ((url: string, init: RequestInit) => {
      requests.push(`${init.method ?? 'GET'} ${url}`);
      return fetch(url, init);
    }) as unknown as FetchLike,
  });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}
/** Whether the caller learns that the option had no effect. */
const told = (r: { code: number; err: string }, option: string) => r.code === 2 || r.err.includes(option);

describe('options without effect', () => {
  it('control: usage --account alone asks for the account', async () => {
    requests.length = 0;
    const r = await vibem(['usage', '--account', 'work']);
    expect(told(r, 'account') || requests.some((x) => x.includes('account=work')), JSON.stringify(r)).toBe(true);
  });

  it.each([
    ['--account', 'work'],
    ['--provider', 'codex'],
    ['--model', 'opus'],
  ])('usage --group-by project %s %s filters or says that it does not', async (option, value) => {
    requests.length = 0;
    const r = await vibem(['usage', '--group-by', 'project', option, value]);
    const sent = requests.some((x) => x.includes(`${option.slice(2)}=${value}`));
    expect(sent || told(r, option.slice(2)), `exit ${r.code}, stdout: ${r.out}, stderr: ${r.err || '(empty)'}`).toBe(true);
  });

  it('usage --kind work without --group-by counts work runs only or says that it does not', async () => {
    requests.length = 0;
    const r = await vibem(['usage', '--kind', 'work']);
    const sent = requests.some((x) => x.includes('kind=work'));
    expect(sent || told(r, 'kind'), `exit ${r.code}, stdout: ${r.out}, stderr: ${r.err || '(empty)'}`).toBe(true);
  });

  it('schedule add --do inbox --priority takes the priority or says that it does not', async () => {
    const line = ['schedule', 'add', 'reminder', '--cron', '0 3 * * *', '--do', 'inbox', '--title', 'Look', '--priority', '1'];
    const r = await vibem(line);
    const s = m.db.repos.schedules.list().find((x) => x.name === 'reminder');
    const taken = JSON.stringify(s?.action ?? {}).includes('priority');
    expect(taken || told(r, 'priority'), `exit ${r.code}, stdout: ${r.out}, stderr: ${r.err || '(empty)'}`).toBe(true);
  });

  it('schedule set --cron --title changes the title of the task or says that it does not', async () => {
    const line = ['schedule', 'add', 'nightly', '--cron', '0 3 * * *', '--do', 'create_task', '--title', 'Old title'];
    const add = await vibem(line);
    expect(add.code, add.err).toBe(0);
    const r = await vibem(['schedule', 'set', 'nightly', '--cron', '0 4 * * *', '--title', 'New title']);
    const s = m.db.repos.schedules.list().find((x) => x.name === 'nightly')!;
    // Not refused: the rest of the command took effect.
    if (r.code === 0) expect(s.cron).toBe('0 4 * * *');
    const title = (s.action as { title?: string }).title;
    expect(
      title === 'New title' || told(r, '--title'),
      `exit ${r.code}, title: ${title}, stdout: ${r.out}, stderr: ${r.err || '(empty)'}`,
    ).toBe(true);
  });

  it('automation set --name --title changes the title of the task or says that it does not', async () => {
    const line = ['automation', 'add', 'follow', '--on', 'task.done', '--do', 'create_task', '--title', 'Old title'];
    const add = await vibem([...line, '--json']);
    expect(add.code, add.err).toBe(0);
    const id = (JSON.parse(add.out) as { id: string }).id;
    const r = await vibem(['automation', 'set', id, '--name', 'follow 2', '--title', 'New title']);
    const a = m.db.repos.automations.get(id)!;
    if (r.code === 0) expect(a.name).toBe('follow 2');
    const title = (a.then as { title?: string }).title;
    expect(
      title === 'New title' || told(r, '--title'),
      `exit ${r.code}, title: ${title}, stdout: ${r.out}, stderr: ${r.err || '(empty)'}`,
    ).toBe(true);
  });
});
