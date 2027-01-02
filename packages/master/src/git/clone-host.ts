/**
 * The address a git host advertises for clones (task VM-3176). Gitea, Forgejo and GitLab build clone URLs from their own
 * setting (`ROOT_URL`, `external_url`), not from the address VibeMachine talks to: when the master cannot reach that
 * host, the API works and every clone, fetch and push fails. VibeMachine never swaps the host by itself: the clone URL
 * is what tells whether the provider hosts a remote and may get its credential (VM-1364). The owner can: the setting
 * {@link CLONE_FROM_URL} of the integration puts its own address into every clone URL (VM-3182).
 */
import { CLONE_FROM_URL, type IntegrationConfig } from '@vibem/shared';
import type { ServiceProbe } from '../outages/probe.js';

/** How long a test waits for the advertised host. */
export const CLONE_HOST_TIMEOUT_MS = 5000;

const ROOT_URL_FIX = 'set ROOT_URL in the [server] section of its app.ini';
const EXTERNAL_URL_FIX = 'set external_url in its gitlab.rb';
const FIX: Readonly<Record<string, string>> = {
  gitea: ROOT_URL_FIX,
  forgejo: ROOT_URL_FIX,
  gitlab: EXTERNAL_URL_FIX,
};

/** Where a self-hosted server's clone address is set, by provider kind; null for a hosted service. */
export function cloneHostFix(provider: string): string | null {
  return FIX[provider] ? `${FIX[provider]} to an address the master can reach` : null;
}

/** The way out when the server cannot be changed (VM-3182); the Gitea of `VIBEM_GITEA_URL` has no such setting. */
export const CLONE_FROM_URL_INSTEAD =
  'If the server cannot be changed, an integration added in VibeMachine has the setting "Clone from this URL": its repos follow';

/** Whether the owner set the integration's own address as the base of its clone URLs (VM-3182). */
export const clonesFromUrl = (cfg: Pick<IntegrationConfig, 'settings'>): boolean =>
  cfg.settings[CLONE_FROM_URL] === true;

/** An address without credentials, query, fragment and trailing slash; a path the server is served below stays. */
export function cloneBase(url: string): string {
  const u = new URL(url);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

/** The clone URL of the repo `fullName` (`owner/name`, GitLab `group/sub/name`) below the address `url`. */
export const cloneUrlAt = (url: string, fullName: string): string => `${cloneBase(url)}/${fullName}.git`;

/** The clone URLs of a repo: with `own` (VM-3182) below that address, and what the server itself says beside it. */
export function cloneUrls(
  advertised: string,
  fullName: string,
  own: string | null,
): { cloneUrl: string; advertisedCloneUrl?: string } {
  return own === null
    ? { cloneUrl: advertised }
    : { cloneUrl: cloneUrlAt(own, fullName), advertisedCloneUrl: advertised };
}

function httpUrl(value: string | null | undefined): URL | null {
  try {
    const url = new URL(value ?? '');
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/**
 * Why the master cannot use the clone address `advertised`, with the fix; null when its host answers, is the one of
 * `known` (the address the API just answered on) or is no http(s) address. The probe carries no credential and no path.
 * `then` = what is left to do after that fix.
 */
export async function cloneHostProblem(input: {
  provider: string;
  advertised: string | null | undefined;
  known?: string | null;
  then?: string;
  probe: ServiceProbe;
}): Promise<string | null> {
  const url = httpUrl(input.advertised);
  if (!url || url.origin === httpUrl(input.known)?.origin) return null;
  const { error } = await input.probe(`${url.origin}/`);
  if (!error) return null;
  const fix = cloneHostFix(input.provider);
  return (
    `the server gives ${url.origin} as its clone address, which the master cannot reach (${error}): ` +
    `clones, fetches and pushes will fail${fix ? `; ${fix}` : ''}${input.then ? `; ${input.then}` : ''}${fix ? `. ${CLONE_FROM_URL_INSTEAD}` : ''}`
  );
}
