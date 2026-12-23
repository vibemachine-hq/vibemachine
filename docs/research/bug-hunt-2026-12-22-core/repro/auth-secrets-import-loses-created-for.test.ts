/**
 * VM-2222: a value pasted into a setting, an integration or an account becomes an auto-named secret with `created_for`:
 * a new value rotates it, and it can be cleaned up once nothing uses it (SPEC §12 "Inline secrets"). The secrets export
 * leaves `created_for` out, so after a move to another master every such secret counts as made by hand: a new value
 * gets a second secret `…_2`, and the replaced credential stays in the vault, not offered by the cleanup.
 */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { MasterDatabase } from '../../../../packages/master/src/db/index.js';
import { InlineSecrets } from '../../../../packages/master/src/secrets/inline.js';
import { SecretTransfer } from '../../../../packages/master/src/secrets/transfer.js';
import { SecretVault } from '../../../../packages/master/src/secrets/vault.js';
import { memoryDb } from '../../../../packages/master/test/db.js';

const PASS = 'a long test passphrase'; // secret-scan: allow (fake)

/** A master with one setting that holds a secret. */
function master() {
  const db: MasterDatabase = memoryDb();
  const vault = new SecretVault({ repos: db.repos, key: randomBytes(32) });
  const inline = new InlineSecrets(vault);
  const setting = { secret: null as string | null };
  inline.addSource(function* () {
    if (setting.secret) yield { secret: setting.secret, kind: 'setting', id: 'gate_hooks.ci.secret', label: 'hook' };
  });
  const paste = (value: string) =>
    (setting.secret = inline.resolve(
      { value },
      { kind: 'setting', id: 'gate_hooks.ci.secret', suggest: 'GATE_HOOK_CI', current: setting.secret, actor: 'owner' },
    ));
  const transfer = new SecretTransfer({ vault, repos: db.repos, kdf: { n: 1024, r: 8, p: 1 } });
  return { db, vault, inline, setting, paste, transfer };
}
let a: ReturnType<typeof master>;
let b: ReturnType<typeof master>;
beforeEach(() => {
  a = master();
  b = master();
});
afterEach(() => {
  a.db.close();
  b.db.close();
});

it('control: on the same master a new value rotates the secret', () => {
  expect(a.paste('first-fake-value')).toBe('GATE_HOOK_CI');
  expect(a.paste('second-fake-value')).toBe('GATE_HOOK_CI');
  expect(a.vault.list().map((s) => s.name)).toEqual(['GATE_HOOK_CI']);
});
it('after a move to another master a new value still rotates it and leaves no old credential behind', async () => {
  a.paste('first-fake-value');
  const { file } = await a.transfer.export(PASS, 'owner');
  await b.transfer.import({ file, passphrase: PASS }, 'owner');
  b.setting.secret = 'GATE_HOOK_CI'; // the settings import brings the name
  b.paste('second-fake-value');
  b.inline.deleteUnused(b.inline.allUnused(), 'owner'); // `vibem secret cleanup`
  expect(b.vault.list().map((s) => s.name)).toEqual(['GATE_HOOK_CI']);
});
