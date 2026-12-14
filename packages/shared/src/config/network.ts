/**
 * Run network policy → runtime spec (SPEC §17.26, task 178). `full`: the project's own bridge network
 * (`vibem-proj-<project>`, task 364 — runs of other projects cannot reach it; outbound NAT as usual). `allowlist`: an
 * internal network whose only way out is the egress sidecar allowing the configured hosts plus the required
 * endpoints (the provider's API/auth hosts, the git provider, the master). `none`: the required endpoints only.
 */
import type { Provider } from '../schemas/common.js';
import type { RuntimeEgress } from '../extensions/runtime.js';
import type { NetworkPolicy } from './schema.js';

/** Hosts a provider CLI needs (API, auth refresh, telemetry it fails without). */
export const PROVIDER_ENDPOINTS: Readonly<Record<Provider, readonly string[]>> = {
  claude: ['api.anthropic.com', 'statsig.anthropic.com', 'console.anthropic.com', 'claude.ai'],
  codex: ['api.openai.com', 'chatgpt.com', 'auth.openai.com', 'ab.chatgpt.com'],
};

/** Port of the egress sidecar's HTTP proxy. */
export const EGRESS_PROXY_PORT = 3128;
/** Sidecar port that forwards to the master API (plain-HTTP masters). */
export const EGRESS_MASTER_PORT = 3100;

/**
 * The bridge network of one project (task 364): its `full` runs, its browser session and the egress sidecars of its
 * restricted runs. Separate per project, so runs of one project cannot open connections to another's containers.
 */
export const projectNetworkName = (projectId: string) => `vibem-proj-${projectId.toLowerCase()}`;

/**
 * A name every master server certificate of the internal CA carries (task VM-580). git cannot pin a CA without
 * checking the host name, so a run's git reaches the master's read proxy as `https://vibem-master:<port>`: the egress
 * sidecar's alias in restricted runs, an `/etc/hosts` entry for the master's address in `full` runs.
 */
export const MASTER_TLS_NAME = 'vibem-master';

/** Host name of a run's egress sidecar inside the run's network (its container name). */
export const egressHost = (runId: string) => `vibem-egress-${runId.toLowerCase()}`;

export interface RunNetworkInput {
  runId: string;
  /** The run's project: `full` runs use its network (task 364); without it the default bridge (older callers). */
  projectId?: string;
  policy: NetworkPolicy;
  /** The mode's allow list (ignored for `full` and `none`). */
  allow: readonly string[];
  provider: Provider;
  /** Master API base URL the run uses (`VIBEM_API`). */
  masterUrl?: string;
  /**
   * The run's clients pin the master's internal CA (task VM-34: `VIBEM_CA_FILE`, no host-name check), so an https
   * master can be reached through the sidecar's TCP forward like a plain-HTTP one.
   */
  masterCaPinned?: boolean;
  /** Git provider base URLs (clone/fetch inside the run). */
  gitUrls?: readonly string[];
  /**
   * The project's open browser session (task 358): its CDP address as the node reaches it. `full` runs use it
   * directly; restricted runs through a TCP forward of the egress sidecar (on the bridge and the run network).
   */
  browser?: { host: string; port: number };
}

export interface RunNetworkPlan {
  /** For `full`: the network to use. */
  network?: string;
  egress?: RuntimeEgress;
  /**
   * Env for the run: proxy variables, for a plain-HTTP master `VIBEM_API` through the sidecar, and with a browser
   * session `VIBEM_BROWSER_CDP` (its CDP base URL as the run reaches it).
   */
  env: Record<string, string>;
}

/** Sidecar port that forwards to the project's browser session (task 358). */
export const EGRESS_BROWSER_PORT = 9222;

const hostOf = (url: string) => {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
};

export function planRunNetwork(input: RunNetworkInput): RunNetworkPlan {
  if (input.policy === 'full') {
    return {
      network: input.projectId ? projectNetworkName(input.projectId) : 'bridge',
      env: input.browser ? { VIBEM_BROWSER_CDP: `http://${input.browser.host}:${input.browser.port}` } : {},
    };
  }
  const host = egressHost(input.runId);
  const proxy = `http://${host}:${EGRESS_PROXY_PORT}`;
  const allow = new Set<string>(PROVIDER_ENDPOINTS[input.provider]);
  if (input.policy === 'allowlist') for (const a of input.allow) allow.add(a.toLowerCase());
  for (const u of input.gitUrls ?? []) {
    const h = hostOf(u);
    if (h) allow.add(h);
  }
  const env: Record<string, string> = {
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: `localhost,127.0.0.1,${host}`,
    no_proxy: `localhost,127.0.0.1,${host}`,
  };
  const forwards: { port: number; target: string }[] = [];
  const aliases: string[] = [];
  if (input.masterUrl) {
    const u = new URL(input.masterUrl);
    if (u.protocol === 'http:' || input.masterCaPinned) {
      // A TCP forward works for every client (the vibem CLI does not use a proxy); TLS only with the pinned internal
      // CA (task VM-34), since the sidecar's name is not in the master's certificate.
      const tls = u.protocol === 'https:';
      forwards.push({ port: EGRESS_MASTER_PORT, target: `${u.hostname}:${u.port || (tls ? '443' : '80')}` });
      env.VIBEM_API = `${tls ? 'https' : 'http'}://${host}:${EGRESS_MASTER_PORT}${u.pathname.replace(/\/$/, '')}`;
      if (tls) {
        // git's read proxy URL (task VM-580): the certificate's fixed name, the sidecar here; never through the proxy.
        aliases.push(MASTER_TLS_NAME);
        env.NO_PROXY += `,${MASTER_TLS_NAME}`;
        env.no_proxy += `,${MASTER_TLS_NAME}`;
      }
    } else {
      allow.add(u.hostname.toLowerCase());
    }
  }
  if (input.browser) {
    // Plain TCP: the CDP WebSocket and the forwarder's token header pass unchanged; the run's NO_PROXY has the host.
    forwards.push({ port: EGRESS_BROWSER_PORT, target: `${input.browser.host}:${input.browser.port}` });
    env.VIBEM_BROWSER_CDP = `http://${host}:${EGRESS_BROWSER_PORT}`;
  }
  return {
    egress: {
      allow: [...allow].sort(),
      ...(forwards.length ? { forwards } : {}),
      ...(aliases.length ? { aliases } : {}),
    },
    env,
  };
}

/**
 * The policy a mode's runs get (task 309): the prompt builder's "no network" (`prompt_builder.<mode>.forbid` holds
 * `network`) narrows `full` to `allowlist`.
 */
export function runNetworkPolicy(policy: NetworkPolicy, forbid: readonly string[]): NetworkPolicy {
  return policy === 'full' && forbid.includes('network') ? 'allowlist' : policy;
}

/**
 * Whether a mode's allow list decides anything (VM-1738): only when its runs get `allowlist`. Under `full` (without the
 * prompt builder's "no network") and `none` the list is kept but does nothing.
 */
export function allowListActive(policy: NetworkPolicy, forbid: readonly string[]): boolean {
  return runNetworkPolicy(policy, forbid) === 'allowlist';
}
