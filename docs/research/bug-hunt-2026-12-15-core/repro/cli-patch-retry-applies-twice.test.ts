// VM-1993: the CLI retries every failed call on a network error or 502-504 (Context.call, RETRY_STATUSES), but only a
// POST carries an Idempotency-Key and the master dedupes only POSTs (register.ts idempotencyContext). A PATCH whose
// answer is lost after the master applied it runs again: `task set --append-description` appends twice, and a write
// with --if-version fails with version_conflict although it was applied.
// Expected: "a retry never runs twice" (packages/cli/src/context.ts call() doc; API.md CLI section, SPEC §17.2).
import type { Task } from '@vibem/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../packages/cli/src/index.js';
import { fakeIO } from '../../../../packages/cli/test/io.js';
import { startTestMaster, type TestMaster } from '../../../../packages/cli/test/master.js';

let m: TestMaster;
beforeEach(async () => {
  m = await startTestMaster();
  const io = fakeIO({ env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner } });
  expect(await main(['project', 'new', 'Retry Proj'], io)).toBe(0);
});
afterEach(async () => {
  await m.close();
});

async function newTask(description: string): Promise<Task> {
  const res = await fetch(`${m.url}/api/v1/projects/retry-proj/tasks`, {
    method: 'POST',
    headers: { authorization: `Bearer ${m.owner}`, 'content-type': 'application/json' },
    body: JSON.stringify({ title: 'Retry me', description }),
  });
  return (await res.json()) as Task;
}

/** Every request reaches the master; the answer of the first PATCH is lost on the way back (connection reset). */
function lossyIO() {
  let lost = false;
  const methods: string[] = [];
  const io = fakeIO({
    env: { VIBEM_API: m.url, VIBEM_TOKEN: m.owner },
    fetch: async (url, init) => {
      methods.push(init.method);
      const res = await globalThis.fetch(url, init);
      if (init.method === 'PATCH' && !lost) {
        lost = true;
        await res.text();
        throw new Error('socket hang up');
      }
      return res;
    },
  });
  return { io, methods };
}

describe('VM-1993 CLI retries of non-POST writes', () => {
  it('task set --append-description appends once when the first answer was lost', async () => {
    const t = await newTask('First part.');
    const { io, methods } = lossyIO();
    const code = await main(['task', 'set', t.key, '--append-description', 'Second part.'], io);
    expect(methods.filter((x) => x === 'PATCH').length).toBeGreaterThanOrEqual(1);
    const after = m.db.repos.tasks.get(t.id)!;
    expect(after.description).toBe('First part.\n\nSecond part.');
    expect(code, io.stderr.join('\n')).toBe(0);
  });

  it('a write with --if-version whose first answer was lost does not report a version conflict for its own write', async () => {
    const t = await newTask('Body.');
    const { io } = lossyIO();
    const code = await main(['task', 'set', t.key, '--title', 'Renamed', '--if-version', String(t.version)], io);
    expect(m.db.repos.tasks.get(t.id)!.title).toBe('Renamed');
    expect(io.stderr.join('\n')).not.toMatch(/version/i);
    expect(code).toBe(0);
  });
});
