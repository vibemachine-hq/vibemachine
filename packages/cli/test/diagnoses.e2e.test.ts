// vibem diagnosis ls/send/done against a real test master (task VM-1022): the controller lists the failure diagnoses of its
// project and reports an outcome, which the owner gets as a notice.
import type { Diagnosis } from '@vibem/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/index.js';
import { fakeIO } from './io.js';
import { startTestMaster, type TestMaster } from './master.js';

let m: TestMaster;
beforeAll(async () => {
  m = await startTestMaster();
  await vibem(['project', 'new', 'Diagnosing']);
});
afterAll(async () => {
  await m.close();
});

async function vibem(argv: string[], token = m.owner) {
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: token, VIBEM_PROJECT: 'diagnosing' } });
  const code = await main(argv, io);
  return { code, out: io.stdout.join('\n'), err: io.stderr.join('\n') };
}

describe('vibem diagnosis (VM-1022)', () => {
  it('lists diagnoses and records an outcome; --outcome and -m are required', async () => {
    const project = m.db.repos.projects.getBySlug('diagnosing')!;
    const d = m.db.repos.diagnoses.create({
      project_id: project.id,
      kind: 'run_failed',
      cause: 'run_failed:dev:agent exited with code #',
      title: 'dev run ABCDEF failed: agent exited with code 1',
      facts: {
        run_id: null,
        mode: 'dev',
        status: 'failed',
        reason: 'agent exited with code 1',
        task_keys: [],
        node: null,
        log: [],
        merge: null,
      },
      target: 'project',
      status: 'sent',
      count: 2,
      run_ids: [],
      outcome: null,
      note: null,
      ref: null,
      notice_id: null,
    });
    const ls = await vibem(['diagnosis', 'ls']);
    expect(ls.code, ls.err).toBe(0);
    expect(ls.out).toContain(`${d.id}  sent  ×2`);
    expect(ls.out).toContain('dev run ABCDEF failed: agent exited with code 1');

    expect((await vibem(['diagnosis', 'done', d.id, '-m', 'x'])).code).toBe(2);
    expect((await vibem(['diagnosis', 'done', d.id, '--outcome', 'later', '-m', 'flaky'])).code).toBe(2);
    expect((await vibem(['diagnosis', 'done', d.id, '--outcome', 'retry'])).code).toBe(2);

    // Not held: nothing to send.
    const send = await vibem(['diagnosis', 'send', d.id]);
    expect(send.code).not.toBe(0);
    expect(send.err).toContain('not held');

    // As the controller: the owner's own outcome makes no notice.
    const controller = m.tokens.create({ scope: `controller:${project.id}` }).secret;
    const done = await vibem(
      ['diagnosis', 'done', d.id, '--outcome', 'retry', '-m', 'flaky under load, retried', '--json'],
      controller,
    );
    expect(done.code, done.err).toBe(0);
    const body = JSON.parse(done.out) as Diagnosis;
    expect(body).toMatchObject({ status: 'done', outcome: 'retry', note: 'flaky under load, retried' });
    const notice = m.db.repos.inbox.get(body.notice_id!)!;
    expect(notice.type).toBe('notice');
    expect(notice.title).toBe('Failure diagnosed, retried: dev run ABCDEF failed: agent exited with code 1 (×2)');
    expect((await vibem(['diagnosis', 'ls'])).out).toContain(`${d.id}  done: retry  ×2`);
  });
});
