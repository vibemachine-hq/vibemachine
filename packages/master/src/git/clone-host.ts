/**
 * The address a git host advertises for clones (task VM-3176). Gitea, Forgejo and GitLab build clone URLs from their own
 * setting (`ROOT_URL`, `external_url`), not from the address VibeMachine talks to: when the master cannot reach that
 * host, the API works and every clone, fetch and push fails. VibeMachine never swaps the host by itself: the clone URL
 * is what tells whether the provider hosts a remote and may get its credential (VM-1364).
 */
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
 */
export async function cloneHostProblem(input: {
  provider: string;
  advertised: string | null | undefined;
  known?: string | null;
  probe: ServiceProbe;
}): Promise<string | null> {
  const url = httpUrl(input.advertised);
  if (!url || url.origin === httpUrl(input.known)?.origin) return null;
  const { error } = await input.probe(`${url.origin}/`);
  if (!error) return null;
  const fix = cloneHostFix(input.provider);
  return (
    `the server gives ${url.origin} as its clone address, which the master cannot reach (${error}): ` +
    `clones, fetches and pushes will fail${fix ? `; ${fix}` : ''}`
  );
}
