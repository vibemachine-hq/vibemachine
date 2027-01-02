/**
 * The account an integration's credential belongs to, asked once per credential: an answer counts only for the address,
 * user and secret it was given for. Only a digest of them is kept.
 */
import { createHash } from 'node:crypto';
import type { IntegrationConfig } from '@vibem/shared';

export class OwnAccounts {
  private readonly known = new Map<string, { digest: string; account: string }>();

  /** `ask` answers null when the host did not say; that is not kept. */
  async of(cfg: IntegrationConfig, ask: () => Promise<string | null>): Promise<string | null> {
    const { method, username, secret } = cfg.auth;
    const digest = createHash('sha256')
      .update(JSON.stringify([cfg.url, method, username, secret]))
      .digest('hex');
    const known = this.known.get(cfg.id);
    if (known?.digest === digest) return known.account;
    const account = await ask();
    if (account) this.known.set(cfg.id, { digest, account });
    return account;
  }
}
