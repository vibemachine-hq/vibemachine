// Regression test (VM-2452): a vault value that contains another one is masked whole in events and transcripts.
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../src/db/index.js';
import { EventBus } from '../src/events/bus.js';
import { Redactor } from '../src/redact.js';
import { SecretVault } from '../src/secrets/vault.js';
import { memoryDb } from './db.js';
import { TranscriptSpool } from '../../node/src/spool.js';

const PASSWORD = 'Zk7-fake-pass-91'; // secret-scan: allow (fake)
const USER = 'orders_app';
const CONN = `Server=db.example.com;User Id=${USER};Password=${PASSWORD};Database=orders`; // secret-scan: allow (fake)

let db: MasterDatabase;
let dir: string;
beforeEach(() => {
  db = memoryDb();
  dir = mkdtempSync(join(tmpdir(), 'vibem-redact-'));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The summary of an event of a master that has just started with these vault secrets. */
function summaryAfterRestart(secrets: Record<string, string>): string {
  const key = randomBytes(32);
  const before = new SecretVault({ repos: db.repos, key, redactor: new Redactor() });
  for (const [name, value] of Object.entries(secrets)) before.put({ name, value });
  const redactor = new Redactor();
  new SecretVault({ repos: db.repos, key, redactor }).loadRedactions();
  const bus = new EventBus({ repos: db.repos, redactor } as never);
  bus.publish({ type: 'run.note', actor: 'system', summary: `connect failed: ${CONN}` } as never);
  return db.repos.events.list({ type: 'run.note' })[0]!.summary!;
}

it('control: the connection string alone is masked in an event', () => {
  expect(summaryAfterRestart({ ORDERS_DB: CONN })).toBe('connect failed: [REDACTED]');
});
it('the connection string stays masked in an event when its user is a secret of its own', () => {
  expect(summaryAfterRestart({ DB_USER: USER, ORDERS_DB: CONN })).not.toContain(PASSWORD);
});
it('the same in the transcript a node writes for a run', async () => {
  const spool = new TranscriptSpool(dir);
  const runId = '01JRUN00000000000000000000';
  spool.setSecrets(runId, [USER, CONN]);
  await spool.append(runId, `echo: ${CONN}`, [{ kind: 'text', text: CONN }]);
  expect(readFileSync(join(dir, `${runId}.jsonl`), 'utf8')).not.toContain(PASSWORD);
});
