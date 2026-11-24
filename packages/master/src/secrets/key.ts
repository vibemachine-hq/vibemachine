import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** AES-256 key length in bytes. */
export const MASTER_KEY_BYTES = 32;

/** Where the vault master key came from (logged; the key itself never is). */
export type MasterKeySource = 'env' | 'file' | 'data-dir' | 'generated' | 'ephemeral';

export class MasterKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MasterKeyError';
  }
}

/**
 * Decodes a 32-byte key written as 64 hex characters or base64/base64url (44/43 characters). Returns undefined for
 * anything else, so a typo never silently becomes a different key.
 */
export function decodeMasterKey(text: string): Buffer | undefined {
  const t = text.trim();
  if (/^[0-9a-fA-F]{64}$/.test(t)) return Buffer.from(t, 'hex');
  if (/^[A-Za-z0-9+/_-]{43}={0,1}$/.test(t)) {
    const key = Buffer.from(t.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (key.length === MASTER_KEY_BYTES) return key;
  }
  return undefined;
}

export interface MasterKeyOptions {
  /** `VIBEM_MASTER_KEY` (hex or base64). */
  key?: string;
  /** `VIBEM_MASTER_KEY_FILE`, e.g. a docker secret `/run/secrets/vibem_master_key`. */
  keyFile?: string;
  /** Fallback key file, created on first start (`<dataDir>/master.key`); undefined = ephemeral key (`:memory:` DB). */
  dataDirKeyFile?: string;
}

/**
 * Resolves the vault master key (SPEC §12): `VIBEM_MASTER_KEY`, else `VIBEM_MASTER_KEY_FILE`, else
 * `<dataDir>/master.key` (generated with mode 0600 on first start). Throws MasterKeyError for a malformed key.
 */
export async function loadMasterKey(opts: MasterKeyOptions): Promise<{ key: Buffer; source: MasterKeySource }> {
  if (opts.key !== undefined && opts.key.trim() !== '') {
    const key = decodeMasterKey(opts.key);
    if (!key) throw new MasterKeyError('VIBEM_MASTER_KEY must be 32 bytes as 64 hex characters or base64');
    return { key, source: 'env' };
  }
  if (opts.keyFile) {
    let text: string;
    try {
      text = await readFile(opts.keyFile, 'utf8');
    } catch (err) {
      throw new MasterKeyError(`cannot read VIBEM_MASTER_KEY_FILE: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    }
    const key = decodeMasterKey(text);
    if (!key) throw new MasterKeyError('VIBEM_MASTER_KEY_FILE must contain 32 bytes as 64 hex characters or base64');
    return { key, source: 'file' };
  }
  if (!opts.dataDirKeyFile) return { key: randomBytes(MASTER_KEY_BYTES), source: 'ephemeral' };

  let existing: string | undefined;
  try {
    existing = await readFile(opts.dataDirKeyFile, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new MasterKeyError(`cannot read ${opts.dataDirKeyFile}: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
    }
  }
  if (existing !== undefined) {
    const key = decodeMasterKey(existing);
    if (!key) throw new MasterKeyError(`${opts.dataDirKeyFile} does not contain a valid master key`);
    return { key, source: 'data-dir' };
  }
  const key = randomBytes(MASTER_KEY_BYTES);
  await mkdir(dirname(opts.dataDirKeyFile), { recursive: true });
  // `wx`: never overwrite a key another process wrote in the meantime.
  await writeFile(opts.dataDirKeyFile, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' });
  await chmod(opts.dataDirKeyFile, 0o600);
  return { key, source: 'generated' };
}
