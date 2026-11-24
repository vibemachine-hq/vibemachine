import { hash, verify } from '@node-rs/argon2';

/** `Algorithm.Argon2id` (an ambient const enum, not importable under verbatimModuleSyntax). */
const ARGON2ID = 2;

/** Password hashing behind an interface so tests can use a fast fake (SPEC §12: argon2id). */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  /** False for a wrong password or an unparsable hash (never throws for bad input). */
  verify(hash: string, password: string): Promise<boolean>;
}

/** argon2id with the OWASP baseline (19 MiB, t=2, p=1): ~50 ms on a Raspberry Pi 5. */
export const argon2idHasher: PasswordHasher = {
  hash: (password) => hash(password, { algorithm: ARGON2ID, memoryCost: 19456, timeCost: 2, parallelism: 1 }),
  async verify(stored, password) {
    try {
      return await verify(stored, password);
    } catch {
      return false;
    }
  },
};
