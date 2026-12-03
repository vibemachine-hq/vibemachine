import { readFileSync } from 'node:fs';
import type { MasterEnv } from '../env.js';
import type { SecretVault } from '../secrets/index.js';

export type GiteaTokenImport = 'imported' | 'present' | 'no_file' | 'empty' | 'unreadable';

/**
 * Bundled Gitea (compose profile `gitea`, task VM-10): its first-run provisioning writes an admin token to
 * `VIBEM_GITEA_TOKEN_FILE`; the master stores it in the vault under `VIBEM_GITEA_TOKEN_SECRET` while that secret is
 * missing. An existing secret is never replaced (the owner may have rotated it); the file is only the hand-over.
 */
export function importGiteaToken(
  env: Pick<MasterEnv, 'giteaTokenFile' | 'giteaTokenSecret'>,
  vault: Pick<SecretVault, 'get' | 'put'>,
): GiteaTokenImport {
  if (!env.giteaTokenFile) return 'no_file';
  if (vault.get(env.giteaTokenSecret)) return 'present';
  let token: string;
  try {
    token = readFileSync(env.giteaTokenFile, 'utf8').trim();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'no_file' : 'unreadable';
  }
  if (!token) return 'empty';
  vault.put({ name: env.giteaTokenSecret, value: token });
  return 'imported';
}
