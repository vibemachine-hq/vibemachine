/**
 * Forgejo on the integration core (SPEC §17.44.2/§17.44.3, task VM-829): the `forgejo` integration adapter, with the
 * Codeberg preset (Forgejo at https://codeberg.org). Forgejo is a fork of Gitea that keeps Gitea's `/api/v1`: its git
 * facet is the same {@link GiteaProvider}, and `detect` probes the same scopes the same way (Forgejo checks token scopes
 * before it looks up the target and names the missing ones like Gitea).
 *
 * Its own detection: Forgejo answers `/api/v1/version` with `<forgejo version>+gitea-<gitea version>` (e.g.
 * `9.0.3+gitea-1.22.0`; without that suffix, `/api/forgejo/v1/version`, which Gitea lacks), so `test` refuses a Gitea
 * added as Forgejo and says to add it as `gitea`. Hosted Forgejo such as Codeberg gives no site-admin token: machine
 * accounts and per-run tokens show as missing (regular mode), like a non-admin Gitea token.
 */
import type { IntegrationConfig, IntegrationPreset } from '@vibem/shared';
import { GiteaIntegrationAdapter } from './gitea-adapter.js';

/** Codeberg (§17.44.2): Forgejo at codeberg.org; only the token is asked for. */
export const CODEBERG_PRESET: IntegrationPreset = { id: 'codeberg', label: 'Codeberg', url: 'https://codeberg.org' };

/** A Forgejo version (`9.0.3+gitea-1.22.0`): Forgejo's own, then the Gitea version it is compatible with. */
const FORGEJO_VERSION = /\+gitea-\d/;

export class ForgejoIntegrationAdapter extends GiteaIntegrationAdapter {
  override readonly name: string = 'forgejo';
  protected override readonly label: string = 'Forgejo';
  readonly presets: readonly IntegrationPreset[] = [CODEBERG_PRESET];

  protected override async serverProblem(cfg: IntegrationConfig, version: string | null): Promise<string | null> {
    if (version === null || FORGEJO_VERSION.test(version)) return null;
    // No Gitea suffix: Forgejo's own version endpoint still tells it apart (Gitea answers 404 there).
    const own = await this.call(cfg, 'GET', '/version', { auth: false, root: '/api/forgejo/v1' });
    if ('error' in own || own.status === 200) return null;
    return `the server reports Gitea ${version}, not Forgejo: add it as a gitea integration`;
  }
}
