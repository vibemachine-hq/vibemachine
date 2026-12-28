// The running master's database check does not hold up its event loop (VM-3081).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { openDatabase } from '../db/index.js';
import { liveSqliteFacts, sqliteFacts } from './live.js';

const dir = mkdtempSync(join(tmpdir(), 'vibem-doctor-live-'));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('checks a database file in a worker, with the answer of the direct check', async () => {
  const { sqlite, close } = openDatabase({ path: join(dir, 'm.db') });
  try {
    const answer = liveSqliteFacts(sqlite).integrity();
    expect(answer).toBeInstanceOf(Promise);
    expect(await answer).toBe(sqliteFacts(sqlite).integrity());
    expect(await answer).toBe('ok');
  } finally {
    close();
  }
  await expect(liveSqliteFacts({ name: join(dir, 'none.db') } as never).integrity()).rejects.toThrow();
});
