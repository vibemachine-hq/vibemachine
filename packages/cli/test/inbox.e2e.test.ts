// CLI e2e (task 196): inbox ls/mine/show/say/answer/resolve/discuss, ask, propose and approve-request against a real
// test master.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { HealthItems } from '../../master/src/inbox/health.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

// A fresh master per test: the listings count what exists (VM-1528).
let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
  await vibem(['project', 'new', 'Inbox Proj']);
});
afterEach(async () => {
  await m.close();
});

async function vibem(argv: string[], opts: { stdin?: string; env?: Record<string, string> } = {}) {
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner, ...opts.env },
    ...(opts.stdin !== undefined ? { stdin: opts.stdin } : {}),
  });
  const code = await main(argv, io);
  return { code, out: io.stdout, err: io.stderr, io };
}

async function newTask(project: string, title: string): Promise<string> {
  const res = await fetch(`${m.url}/api/v1/projects/${project}/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title }),
  });
  return ((await res.json()) as { key: string }).key;
}

const idOf = (out: string[]) => /^\w+ ([0-9A-Z]{26}) /.exec(out[0] ?? '')?.[1] as string;
const parse = <T>(out: string[]) => JSON.parse(out.join('\n')) as T;

describe('vibem ask', () => {
  it('asks with options, default, auto-resolve and a linked task; ls/show print auto_resolve_at', async () => {
    const key = await newTask('inbox-proj', 'Pick a storage engine');
    const asked = await vibem(
      [
        'ask',
        'Which database?',
        '-p',
        'inbox-proj',
        '--opt',
        'pg=PostgreSQL',
        '--opt',
        'lite:SQLite (embedded)',
        '--default',
        'lite',
        '--auto-resolve',
        '2h',
        '--task',
        key,
        '-c',
        '-',
      ],
      { stdin: 'We need one.\n' },
    );
    expect(asked.code).toBe(0);
    expect(asked.out[0]).toMatch(
      /^created [0-9A-Z]{26} {2}question {2}open {2}Which database\? {2}auto lite at \d{4}-\d\d-\d\dT[\d:.]+Z$/,
    );
    const id = idOf(asked.out);
    const show = await vibem(['inbox', 'show', id]);
    expect(show.out).toContain('inbox: Which database?');
    expect(show.out).toContain('options:');
    expect(show.out).toContain('  pg: PostgreSQL');
    expect(show.out).toContain('  lite: SQLite (embedded)  (default)');
    expect(show.out).toContain('context: We need one.');
    expect(show.out.some((l) => /^auto resolve at: \d{4}-/.test(l))).toBe(true);
    expect(show.out.some((l) => l.startsWith('tasks: '))).toBe(true);
    const json = parse<{ auto_resolve_after: number; task_ids: string[]; default_option: string }>(
      (await vibem(['inbox', 'show', id, '--json'])).out,
    );
    expect(json.auto_resolve_after).toBe(120);
    expect(json.default_option).toBe('lite');
    expect(json.task_ids).toHaveLength(1);
  });

  it('blocking, urgent, global items and --auto-resolve never', async () => {
    const asked = await vibem([
      'ask',
      'Ship on Friday?',
      '--global',
      '--opt',
      'y=Yes',
      '--opt',
      'n=No',
      '--default',
      'n',
      '--auto-resolve',
      'never',
      '--urgent',
      '--blocking',
      '--json',
    ]);
    expect(asked.code).toBe(0);
    const item = parse<{
      id: string;
      project_id: string | null;
      urgency: string;
      blocking: boolean;
      auto_resolve_at: unknown;
    }>(asked.out);
    expect(item).toMatchObject({ project_id: null, urgency: 'urgent', blocking: true, auto_resolve_at: null });
    const global = await vibem(['inbox', 'ls', '--project', 'global']);
    // Other tests of this file may add global items too (one master per file).
    expect(global.out.filter((l) => l.startsWith(`${item.id}  `))).toEqual([
      expect.stringMatching(/question {2}open {2}urgent {2}blocking {2}Ship on Friday\?$/),
    ]);
  });

  it('usage errors exit 2, server validation exits 1', async () => {
    expect((await vibem(['ask'])).code).toBe(2);
    expect((await vibem(['ask', 'Q?', '--opt', 'novalue'])).code).toBe(2);
    expect((await vibem(['ask', 'Q?', '--opt', 'a=A', '--default', 'a', '--auto-resolve', 'soon'])).code).toBe(2);
    expect((await vibem(['ask', 'Q?', '--urgent', '--low'])).code).toBe(2);
    const bad = await vibem(['ask', 'Q?', '--opt', 'a=A', '--default', 'b', '--global']);
    expect(bad.code).toBe(1);
    expect(bad.err.join('\n')).toMatch(/validation_failed[\s\S]*default/);
    expect((await vibem(['ask', 'Q?', '-p', 'no-such-project'])).code).toBe(1);
  });
});

describe('vibem notice (task VM-882)', () => {
  it('posts a notice nobody answers, linked to tasks; an empty text exits 2', async () => {
    const key = await newTask('inbox-proj', 'Flaky e2e on arm64');
    const r = await vibem(['notice', 'Heads-up: e2e flakes on arm64', '-p', 'inbox-proj', '--task', key, '--json']);
    expect(r.code, r.err.join('\n')).toBe(0);
    const item = parse<{ type: string; urgency: string; blocking: boolean; task_ids: string[] }>(r.out);
    expect(item).toMatchObject({ type: 'notice', urgency: 'low', blocking: false });
    expect(item.task_ids).toHaveLength(1);
    const plain = await vibem(['notice', 'second one', '-p', 'inbox-proj']);
    expect(plain.code).toBe(0);
    expect(plain.out[0]).toMatch(/^posted /);
    expect((await vibem(['notice', '  ', '-p', 'inbox-proj'])).code).toBe(2);
  });
});

describe('vibem followup (task VM-887)', () => {
  it('files a waiting follow-up for a task; --when is required and checked', async () => {
    const key = await newTask('inbox-proj', 'Schema change');
    const r = await vibem(['followup', 'Drop the old column', '-p', 'inbox-proj', '--when', `merged:${key}`, '--json']);
    expect(r.code, r.err.join('\n')).toBe(0);
    const body = parse<{ followup: { status: string; kind: string; for: string }; task: { status: string } }>(r.out);
    expect(body.followup).toMatchObject({ status: 'waiting', kind: 'merged', for: 'dev' });
    expect(body.task.status).toBe('backlog');
    const plain = await vibem([
      'followup',
      'Tell me',
      '-p',
      'inbox-proj',
      '--when',
      `merged:${key}`,
      '--for',
      'controller',
    ]);
    expect(plain.code).toBe(0);
    expect(plain.out[0]).toMatch(/^follow-up \S+ waiting \(merged:\S+, for controller\): Tell me$/);
    // What waits for what (VM-2827).
    const waiting = await vibem(['followup', 'ls', '-p', 'inbox-proj', '--status', 'waiting']);
    expect(waiting.code, waiting.err.join('\n')).toBe(0);
    expect(waiting.out.join('\n')).toContain(`merged:${key}`);
    expect((await vibem(['followup', 'x', '-p', 'inbox-proj'])).code).toBe(2);
    expect((await vibem(['followup', 'x', '-p', 'inbox-proj', '--when', `merged:${key}`, '--for', 'ops'])).code).toBe(
      2,
    );
    expect((await vibem(['followup', 'x', '-p', 'inbox-proj', '--when', 'later:VM-1'])).code).toBe(1);
  });
});

describe('vibem propose / approve-request', () => {
  it('creates proposal and approval items', async () => {
    const prop = await vibem(['propose', 'Add dark mode', '-p', 'inbox-proj', '-d', '-'], {
      stdin: 'Users asked for it.\n',
    });
    expect(prop.code).toBe(0);
    expect(prop.out[0]).toMatch(/^created [0-9A-Z]{26} {2}proposal {2}open {2}Add dark mode$/);
    expect((await vibem(['inbox', 'show', idOf(prop.out)])).out).toContain('context: Users asked for it.');
    // Machine markers are hidden (task 318).
    const marked = await vibem(['propose', 'Marked', '-p', 'inbox-proj', '-d', '-'], {
      stdin: 'Visible part.\n\n<!-- vibem-budget:run|X| -->\n',
    });
    const shown = (await vibem(['inbox', 'show', idOf(marked.out)])).out.join('\n');
    expect(shown).toContain('context: Visible part.');
    expect(shown).not.toContain('vibem-budget');

    const appr = await vibem([
      'approve-request',
      'publish',
      'Publish v1.2 to the registry',
      '-p',
      'inbox-proj',
      '--low',
      '--no-wait',
    ]);
    expect(appr.code).toBe(0);
    expect(appr.out[0]).toMatch(/approval {2}open {2}low {2}gate:publish {2}Publish v1\.2 to the registry$/);
    const show = await vibem(['inbox', 'show', idOf(appr.out)]);
    expect(show.out).toContain('gate: publish');
    expect(show.out).toContain('  approve: Approve');
    expect(show.out).toContain('  reject: Reject');
    expect((await vibem(['approve-request', 'publish'])).code).toBe(2);
  });

  it('approve-request waits for the owner: exit 0 when approved, 1 when rejected or at the timeout (task 53)', async () => {
    // The owner answers while the agent waits (the fake sleep is the moment between two polls).
    const waitWith = async (answer: { option: string; text?: string } | null, extra: string[] = []) => {
      const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
      const sleep = io.sleep!;
      io.sleep = async (ms) => {
        const out = io.stdout.join('\n');
        const id = (/"id":\s*"([0-9A-Z]{26})"/.exec(out) ?? /([0-9A-Z]{26})/.exec(io.stdout[0] ?? ''))?.[1];
        if (answer && id) {
          await fetch(`${m.url}/api/v1/inbox/${id}/answer`, {
            method: 'POST',
            headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
            body: JSON.stringify(answer),
          });
        }
        await sleep(ms);
      };
      const code = await main(['approve-request', 'publish', 'Ship it', '-p', 'inbox-proj', ...extra], io);
      return { code, out: io.stdout, err: io.stderr };
    };
    const ok = await waitWith({ option: 'approve', text: 'go ahead' });
    expect(ok.code).toBe(0);
    expect(ok.err[0]).toMatch(/^waiting for the owner to answer [0-9A-Z]{26} \(gate publish\)…$/);
    expect(ok.out.at(-1)).toBe('approved by owner: go ahead');
    // --json: stdout stays the item, the approved line goes to stderr (VM-2007).
    const json = await waitWith({ option: 'approve', text: 'go ahead' }, ['--json']);
    expect(json.code).toBe(0);
    expect((JSON.parse(json.out.join('\n')) as { gate?: string }).gate).toBe('publish');
    expect(json.err.at(-1)).toBe('approved by owner: go ahead');

    const no = await waitWith({ option: 'reject', text: 'not now' });
    expect(no.code).toBe(1);
    expect(no.err.at(-1)).toBe('vibem: not approved (reject: not now) — do not perform the gated action');

    const late = await waitWith(null, ['--timeout', '12']);
    expect(late.code).toBe(1);
    expect(late.err.at(-1)).toMatch(/no answer after the timeout; the request stays open/);

    // Unknown gates are refused by the master.
    const bad = await vibem(['approve-request', 'launch', 'Rockets', '-p', 'inbox-proj', '--no-wait']);
    expect(bad.code).not.toBe(0);
    expect(bad.err.join('\n')).toMatch(/unknown gate launch/);
  });
});

describe('vibem inbox', () => {
  it('ls with filters and list flags, mine, say, answer, resolve, discuss', async () => {
    const a = idOf((await vibem(['ask', 'First?', '-p', 'inbox-proj', '--opt', 'x=X', '--opt', 'y=Y'])).out);
    const b = idOf((await vibem(['ask', 'Second?', '-p', 'inbox-proj', '--type', 'decision'])).out);

    const ls = await vibem(['inbox', 'ls', '-p', 'inbox-proj', '--status', 'open']);
    expect(ls.code).toBe(0);
    expect(ls.out[0]).toContain(b); // newest first
    expect(ls.out.every((l) => !l.includes('undefined'))).toBe(true);
    const decisions = await vibem(['inbox', 'ls', '--type', 'decision']);
    expect(decisions.out.map((l) => l.split('  ')[0])).toEqual([b]);
    const page = await vibem(['inbox', 'ls', '-n', '1']);
    expect(page.out).toHaveLength(1);
    expect(page.err[0]).toMatch(/^more: --cursor /);
    const all = await vibem(['inbox', 'ls', '-n', '1', '--all', '--json']);
    const allItems = parse<{ items: unknown[]; next_cursor: unknown }>(all.out);
    expect(allItems.items.length).toBeGreaterThanOrEqual(2);
    expect(allItems.next_cursor).toBeNull();
    const fields = await vibem(['inbox', 'ls', '--fields', 'type,title', '--filter', 'title[contains]=first']);
    expect(fields.out).toEqual(['question  First?']);
    const mine = await vibem(['inbox', 'mine', '--json']);
    // Items this token created; others (health items, items made through the repos) are not mine.
    const mineIds = parse<{ items: { id: string }[] }>(mine.out).items.map((i) => i.id);
    expect(mineIds).toEqual(expect.arrayContaining([a, b]));
    expect(mineIds.length).toBeLessThanOrEqual(allItems.items.length);

    const said = await vibem(['inbox', 'say', a, '-'], { stdin: 'Any news?\n' });
    expect(said.code).toBe(0);
    expect(said.out[0]).toMatch(/^said /);
    expect((await vibem(['inbox', 'say', a])).code).toBe(2);
    // The owner's discuss goes to the project controller (task 79); no node here, so it says why it cannot start.
    const discuss = await vibem(['inbox', 'discuss', a]);
    expect(discuss.code).toBe(1);
    expect(discuss.err.join('\n')).toMatch(/node/i);
    const show = await vibem(['inbox', 'show', a]);
    expect(show.out).toContain('thread:');
    expect(show.out.some((l) => /^ {2}\S+ {2}owner {2}Any news\?$/.test(l))).toBe(true);

    expect((await vibem(['inbox', 'answer', a])).code).toBe(2);
    const stale = await vibem(['inbox', 'answer', a, 'x', '--if-version', '1']);
    expect(stale.code).toBe(1);
    expect(stale.err.join('\n')).toMatch(/version_conflict/);
    const ans = await vibem(['inbox', 'answer', a, 'x', '-m', 'Because.']);
    expect(ans.code).toBe(0);
    expect(ans.out[0]).toMatch(new RegExp(`^answered ${a} {2}question {2}answered {2}First\\?$`));
    expect((await vibem(['inbox', 'show', a])).out).toContainEqual(
      expect.stringMatching(/^answer: x {2}Because\. {2}by owner /),
    );
    expect((await vibem(['inbox', 'answer', a, 'y'])).code).toBe(1); // only open items

    const textOnly = await vibem(['inbox', 'answer', b, '-m', 'Go with the simple one.', '--json']);
    expect(parse<{ answer: { option: unknown; text: string } }>(textOnly.out).answer).toMatchObject({
      option: null,
      text: 'Go with the simple one.',
    });
    const resolved = await vibem(['inbox', 'resolve', a]);
    expect(resolved.out[0]).toMatch(/^resolved .* {2}resolved {2}First\?$/);
    expect((await vibem(['inbox', 'show', '01ARZ3NDEKTSV4RRFFQ69G5FAV'])).code).toBe(1);
    expect((await vibem(['inbox', 'show'])).code).toBe(2);
  });

  it('marks auto-resolved (expired) items with the applied default', async () => {
    const id = idOf(
      (
        await vibem([
          'ask',
          'Tabs or spaces?',
          '-p',
          'inbox-proj',
          '--opt',
          't=Tabs',
          '--opt',
          's=Spaces',
          '--default',
          's',
          '--auto-resolve',
          '1m',
        ])
      ).out,
    );
    m.db.repos.inbox.update(id, { auto_resolve_at: '2000-01-01T00:00:00.000Z' });
    expect(m.app.inbox?.expireDue()).toBe(1);
    const ls = await vibem(['inbox', 'ls', '--status', 'expired']);
    expect(ls.out).toHaveLength(1);
    expect(ls.out[0]).toBe(`${id}  question  auto-resolved(s)  Tabs or spaces?`);
    const show = await vibem(['inbox', 'show', id]);
    expect(show.out).toContain('status: auto-resolved(s)');
    expect(show.out).toContainEqual(expect.stringMatching(/^answer: s {2}by auto \(auto-resolved default\) /));
    const json = parse<{ status: string; answer: { by: string } }>((await vibem(['inbox', 'show', id, '--json'])).out);
    expect(json).toMatchObject({ status: 'expired', answer: { by: 'auto' } });
  });
});

describe('system health items (VM-145)', () => {
  it('inbox ls --type health lists them; inbox mute mutes and lifts the check', async () => {
    const item = new HealthItems({ repos: m.db.repos }).raise({
      key: 'doctor:disk@N9',
      title: 'Disk almost full on n9',
      context: '93 % used',
      urgency: 'urgent',
    }).item;
    const ls = await vibem(['inbox', 'ls', '--type', 'health']);
    expect(ls.code).toBe(0);
    expect(ls.out.every((l) => / {2}health {2}/.test(l))).toBe(true);
    expect(ls.out.filter((l) => l.startsWith(item.id))[0]).toMatch(
      new RegExp(`^${item.id} {2}health {2}open {2}urgent {2}Disk almost full on n9$`),
    );
    expect((await vibem(['inbox', 'mute', item.id, 'soon'])).code).toBe(2);
    const muted = await vibem(['inbox', 'mute', item.id, '2h']);
    expect(muted.code).toBe(0);
    expect(muted.out[0]).toMatch(
      /^muted \S+ {2}health {2}resolved {2}urgent {2}Disk almost full on n9 {2}muted until \d{4}-/,
    );
    const show = await vibem(['inbox', 'show', item.id]);
    expect(show.out).toContain('check: doctor:disk@N9');
    expect(show.out.some((l) => l.startsWith('muted until: '))).toBe(true);
    const lifted = await vibem(['inbox', 'mute', item.id, '0']);
    expect(lifted.out[0]).toMatch(/^unmuted /);
    expect(lifted.out[0]).not.toMatch(/muted until/);
  });

  it('ack: "Got it" on one or several health items (VM-447)', async () => {
    const health = new HealthItems({ repos: m.db.repos });
    const a = health.raise({ key: 'guard:RA', title: 'Run stopped by the guard', context: '' }).item;
    const b = health.raise({ key: 'guard:RB', title: 'Run stopped by the guard', context: '' }).item;
    const res = await vibem(['inbox', 'ack', a.id, b.id]);
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out).toHaveLength(2);
    expect(res.out[0]).toMatch(new RegExp(`^acknowledged ${a.id} {2}health {2}resolved `));
  });
});

describe('vibem inbox bulk (VM-933)', () => {
  it('accepts the recommended option of a project selection by type, skipping approvals; per-item lines', async () => {
    await vibem(['project', 'new', 'Bulk Proj']);
    const ask = async (title: string, ...extra: string[]) =>
      idOf((await vibem(['ask', title, '-p', 'bulk-proj', '--opt', 'a=Yes', '--opt', 'b=No', ...extra])).out);
    const q1 = await ask('First?', '--default', 'a');
    const q2 = await ask('Second?', '--default', 'a', '--recommend', 'b');
    const q3 = await ask('Third?');
    const gate = idOf((await vibem(['approve-request', 'publish', 'Ship it?', '-p', 'bulk-proj', '--no-wait'])).out);
    const dry = await vibem([
      'inbox',
      'bulk',
      'accept',
      '-p',
      'bulk-proj',
      '--type',
      'question',
      '--dry-run',
      '--json',
    ]);
    expect(dry.code, dry.err.join('\n')).toBe(0);
    expect(parse<{ applied: number; skipped: number }>(dry.out)).toMatchObject({ applied: 2, skipped: 1 });
    const res = await vibem(['inbox', 'bulk', 'accept', q1, q2, q3, gate]);
    expect(res.code, res.err.join('\n')).toBe(0);
    expect(res.out[0]).toMatch(new RegExp(`^applied {2}${q1} {2}question {2}option:a `));
    expect(res.out[1]).toMatch(new RegExp(`^applied {2}${q2} {2}question {2}option:b `));
    expect(res.out[2]).toMatch(/^skipped .*\(no recommended or default option\)$/);
    expect(res.out[3]).toMatch(/^skipped .*\(approvals are never accepted in bulk\)$/);
    expect(res.out.at(-1)).toBe('2 applied, 2 skipped, 0 failed');
  });

  it('refuses an unknown action and a call without ids or a selection', async () => {
    expect((await vibem(['inbox', 'bulk', 'approve', '01M00000000000000000000000'])).code).not.toBe(0);
    const res = await vibem(['inbox', 'bulk', 'ack']);
    expect(res.code).not.toBe(0);
    expect(res.err.join('\n')).toMatch(/name item ids or select them/);
  });

  it('exits 1 when an item failed', async () => {
    const res = await vibem(['inbox', 'bulk', 'resolve', '01M00000000000000000000000']);
    expect(res.code).toBe(1);
    expect(res.out[0]).toMatch(/^failed {2}01M00000000000000000000000 {2}- .*\(inbox item not found\)$/);
  });
});

describe('question groups (VM-927)', () => {
  it('ask refuses several questions in one item and tells the agent to split them', async () => {
    const res = await vibem(['ask', 'Open points', '-p', 'inbox-proj', '-c', 'Q1: auth?\nQ2: host?']);
    expect(res.code).not.toBe(0);
    expect(res.err.join('\n')).toMatch(/asks 2 questions \(Q1, Q2\): file one question\/decision item per question/);
  });

  it('ask --group/--recommend; ls/show print them; inbox wait --group returns once every question is answered', async () => {
    const ask = async (title: string) =>
      idOf(
        (
          await vibem([
            'ask',
            title,
            '-p',
            'inbox-proj',
            '--opt',
            'a=Yes',
            '--opt',
            'b=No',
            '--default',
            'a',
            '--recommend',
            'b',
            '--group',
            'VM-1-setup',
          ])
        ).out,
      );
    const one = await ask('Vault auth?');
    const two = await ask('Ollama host?');
    const ls = await vibem(['inbox', 'ls', '-p', 'inbox-proj', '--group', 'VM-1-setup']);
    expect(ls.out).toHaveLength(2);
    expect(ls.out.every((l) => l.includes('group:VM-1-setup'))).toBe(true);
    const show = (await vibem(['inbox', 'show', one])).out;
    expect(show).toContain('group: VM-1-setup');
    expect(show).toContain('recommended: b');
    expect(show).toContain('  b: No  (recommended)');

    // The owner answers one question per poll; the wait ends when both are answered.
    const pending = [one, two];
    const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
    const sleep = io.sleep!;
    io.sleep = async (ms) => {
      const id = pending.shift();
      if (id) {
        await fetch(`${m.url}/api/v1/inbox/${id}/answer`, {
          method: 'POST',
          headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
          body: JSON.stringify({ option: 'b' }),
        });
      }
      await sleep(ms);
    };
    const code = await main(['inbox', 'wait', '--group', 'VM-1-setup', '-p', 'inbox-proj'], io);
    expect(code).toBe(0);
    expect(io.clock.slept).toHaveLength(2);
    expect(io.stderr[0]).toBe('waiting for answers to 2 item(s) of group VM-1-setup…');
    expect(io.stderr.filter((l) => l.startsWith('answered '))).toHaveLength(2);
    expect(io.stdout).toHaveLength(2);
    expect(io.stdout.every((l) => l.endsWith('→ b (No) by owner'))).toBe(true);

    // Still open at the timeout: exit 1, the open ids named.
    const three = await ask('Trials?');
    const late = await vibem(['inbox', 'wait', three, '--timeout', '6']);
    expect(late.code).toBe(1);
    expect(late.err.at(-1)).toContain(`1 of 1 still open after the timeout (${three})`);
    expect((await vibem(['inbox', 'wait'])).code).not.toBe(0);
  });
});

describe('stale items (VM-934)', () => {
  it('inbox clear-stale resolves the stale items and ls marks them', async () => {
    const key = await newTask('inbox-proj', 'Soon cancelled');
    const id = idOf((await vibem(['ask', 'Still needed?', '-p', 'inbox-proj', '--task', key])).out);
    await fetch(`${m.url}/api/v1/tasks/${key}/cancel`, {
      method: 'POST',
      headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    m.app.inbox!.sweepStale();
    const ls = await vibem(['inbox', 'ls', '-p', 'inbox-proj', '--status', 'open']);
    expect(ls.out.find((l) => l.startsWith(id))).toContain('  stale  ');
    expect(
      (await vibem(['inbox', 'show', id])).out.some((l) => l.startsWith(`stale: ${key} is cancelled (since `)),
    ).toBe(true);
    const cleared = await vibem(['inbox', 'clear-stale', '-p', 'inbox-proj']);
    expect(cleared.code).toBe(0);
    expect(cleared.out).toEqual([expect.stringMatching(new RegExp(`^resolved ${id} .*\\(${key} is cancelled\\)$`))]);
    expect((await vibem(['inbox', 'clear-stale'])).out).toEqual(['no stale items']);
  });
  it('inbox suggest proposes an answer, --clear removes it (VM-932)', async () => {
    const id = idOf(
      (await vibem(['ask', 'Secret per env?', '-p', 'inbox-proj', '--opt', 'a=Per env', '--opt', 'b=Shared'])).out,
    );
    expect((await vibem(['inbox', 'suggest', id])).code).toBe(2);
    const s = await vibem(['inbox', 'suggest', id, 'a', '-m', 'Like deploy.yml', '--json']);
    expect(s.code).toBe(0);
    expect(parse<{ suggestion: { option: string; text: string } }>(s.out).suggestion).toMatchObject({
      option: 'a',
      text: 'Like deploy.yml',
    });
    const cleared = await vibem(['inbox', 'suggest', id, '--clear', '--json']);
    expect(parse<{ suggestion: unknown }>(cleared.out).suggestion).toBeNull();
  });
});
