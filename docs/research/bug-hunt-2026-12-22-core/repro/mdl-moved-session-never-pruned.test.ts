// VM-2222: transcript retention deletes a run's provider session files on its node (`sessions.prune`), but only in the
// dir of the run's present account. A run that moved to another account on a usage limit (VM-1677) left the whole
// conversation in the dir of its old one, where nothing ever deletes it: the node reports the run as pruned and the
// master forgets the session. Expected (SPEC, transcript retention, VM-7): the node "deletes the provider session files
// the platform created for it in the node's account dir".
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { pruneProviderSessions } from '../../../../packages/node/src/provider-sessions.js';
import { copyProviderSession } from '../../../../packages/node/src/session-copy.js';

const A = '01M8A0000000000000000000A1';
const B = '01M8A0000000000000000000B2';
const RUN = '01M8A0000000000000000000R1';
const SESSION = '6e1d4a9f-3b52-4d66-8c1f-1a4e9c2b8b21';
let accounts: string;
beforeEach(async () => {
  accounts = await mkdtemp(join(tmpdir(), 'vibem-hunt-prune-'));
});
afterEach(() => rm(accounts, { recursive: true, force: true }));

const file = (account: string, provider: string, rel: string) => join(accounts, account, provider, rel);
async function write(path: string) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, 'the conversation');
}
const left = async (paths: string[]) => {
  const out: string[] = [];
  for (const p of paths) {
    await access(p).then(
      () => out.push(p.slice(accounts.length + 1)),
      () => undefined,
    );
  }
  return out;
};

it.each([
  ['claude', `projects/-workspace/${SESSION}.jsonl`],
  ['codex', `sessions/2026/12/22/rollout-2026-12-22T10-00-00-${SESSION}.jsonl`],
] as const)('%s: a session that moved from account A to B is deleted in both dirs', async (provider, rel) => {
  await write(file(A, provider, rel));
  // The node moves the session when the run resumes on account B; the run's `account_id` is B from then on.
  await copyProviderSession(join(accounts, A, provider), join(accounts, B, provider), SESSION);
  const res = await pruneProviderSessions(accounts, [
    { run_id: RUN, account_id: B, provider, session_id: SESSION },
  ]);
  expect(res).toMatchObject({ pruned: [RUN], errors: [] }); // the master now sets session_ref to null: never asked again
  expect(await left([file(A, provider, rel), file(B, provider, rel)])).toEqual([]);
});

it('control: a session that stayed on its account is deleted', async () => {
  const path = file(A, 'claude', `projects/-workspace/${SESSION}.jsonl`);
  await write(path);
  await pruneProviderSessions(accounts, [{ run_id: RUN, account_id: A, provider: 'claude', session_id: SESSION }]);
  expect(await left([path])).toEqual([]);
});

it('a session in the dir of a login made by hand (`accounts/<name>/`, which runs use too) is deleted', async () => {
  const path = file('claude-max', 'claude', `projects/-workspace/${SESSION}.jsonl`);
  await write(path);
  const res = await pruneProviderSessions(accounts, [
    { run_id: RUN, account_id: A, provider: 'claude', session_id: SESSION },
  ]);
  expect(res.pruned).toEqual([RUN]); // the master now forgets the session
  expect(await left([path])).toEqual([]);
});
