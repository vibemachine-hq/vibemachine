import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_PORT, isRole, type Role } from '@vibem/shared';
import { browserGuardProblems } from './auth/browser.js';
import { cidrProblems, singleHostProblems } from './auth/network.js';

export interface MasterEnv {
  role: Role;
  dataDir: string;
  /** SQLite database file (`VIBEM_DB_PATH`, default `<dataDir>/vibemachine.db`; `:memory:` for throwaway runs). */
  dbPath: string;
  port: number;
  host: string;
  logLevel: string;
  /** Max time for graceful shutdown before the process exits anyway. */
  shutdownTimeoutMs: number;
  /**
   * `VIBEM_SCHEDULER` (task 530): only the **initial** value of config `cluster.scheduler` — written once at startup
   * while the global config does not set it; afterwards the Settings switch wins at runtime. null = not given.
   */
  schedulerSeed?: 'on' | 'off' | null;
  /** `VIBEM_SCHEDULER_LOCK=off` (task 530): a hard lock — the scheduler never starts runs, the switch shows it. */
  schedulerLocked?: boolean;
  /** `VIBEM_TRUSTED_CIDRS`: individual client addresses that get an owner session without a password (SPEC §12). */
  trustedCidrs: string[];
  /** `VIBEM_TRUSTED_PROXIES`: reverse proxies whose `X-Forwarded-For` / `-Proto` headers are honoured. */
  trustedProxies: string[];
  /** `VIBEM_PUBLIC_HOSTS`: host names the master is reached by (trusted-network auto-login works only for these,
   * IP literals and localhost — DNS rebinding protection, SPEC §12). */
  publicHosts: string[];
  /** `VIBEM_ALLOWED_ORIGINS`: extra browser origins allowed to use cookie/trusted access (e.g. a dev server). */
  allowedOrigins: string[];
  /** `VIBEM_MASTER_KEY`: vault master key (hex/base64, 32 bytes). Never log it (the redactor masks `masterKey`). */
  masterKey: string | undefined;
  /**
   * `VIBEM_NATIVE_BUNDLE_DIR` (task VM-590): native release bundles the master serves to `vibem self-update`
   * (default `<dataDir>/bundles`).
   */
  nativeBundleDir?: string;
  /** `VIBEM_MASTER_KEY_FILE`: file holding the master key (docker secret). Default: `<dataDir>/master.key`. */
  masterKeyFile: string | undefined;
  /**
   * `VIBEM_GIT_PROVIDER`: name of a registered git provider (built-ins `builtin`, `gitea`, `none`; SPEC §17.4,
   * §17.33); default `gitea` when `VIBEM_GITEA_URL` is set, else `builtin` when `VIBEM_DATA_DIR` is set (every image),
   * else `none`. An unregistered name fails at startup.
   */
  gitProvider: string;
  /**
   * Base URL of the built-in git server in clone URLs (task 322): `VIBEM_GIT_BASE_URL`, else `VIBEM_RUN_MASTER_URL`,
   * else `http://127.0.0.1:<port>`. Nodes must reach it.
   */
  gitBaseUrl: string;
  /**
   * `VIBEM_NODE_SECRETS_INSECURE=1`: owner opt-in to deliver session secrets to nodes over plain ws:// from
   * non-loopback addresses (trusted LAN/VPN; task 214, SECURITY.md G2). Default off.
   */
  nodeSecretsInsecure?: boolean;
  /**
   * `VIBEM_NODE_LOST_AFTER_S` (task VM-267): how long a node stays unreachable before its active runs are lost and
   * their tasks go back to ready (default 10 min, at least 30 s). Short values suit test clusters.
   */
  nodeLostAfterMs?: number;
  /**
   * `VIBEM_DOCTOR_DELAY_S` (task VM-415): seconds after start before the scheduled self-test looks whether a run is due
   * (default 60; `0` at once). Short values suit e2e tests of a fresh install.
   */
  doctorStartDelayMs?: number;
  /**
   * `VIBEM_NODE_TLS` (default on, task 260): the master's internal CA and TLS for nodes on the same port; `0` turns it
   * off (plain ws:// only).
   */
  nodeTls: boolean;
  /**
   * `VIBEM_PREVIEW_HOST`: host suffix of per-run preview origins `<run>-<port>.<suffix>` (task 253; needs a wildcard
   * DNS name pointing at the master). Config `preview.host` wins over it; unset and without config the suffix is
   * `<master ip>.sslip.io` (task 271); config `preview.host: off` = the sandboxed path `/api/v1/preview/…` only.
   */
  previewHost?: string;
  /** `VIBEM_MCP_TOOLS`: tool groups/names the HTTP `vibem-mcp` endpoint offers (empty = all, task 144). */
  mcpTools?: string;
  /**
   * `VIBEM_RUN_IMAGE`: the master's own run image (e.g. `vibemachine-run:prod-<sha>`, task VM-298) — sent to nodes as
   * `run.start.master_image`, so every node runs the same image when it has it or can pull it from the registry.
   */
  runImage?: string;
  /**
   * `VIBEM_INSTALL_METHOD` / `VIBEM_INSTALL_DIR`: how and where this master was installed (install.sh writes them into
   * the compose `.env`, task VM-1332); shown with the master update (task VM-1334).
   */
  install?: { method: string; dir: string | null };
  /** `VIBEM_GITEA_URL`: base URL of the Gitea server (bundled or external). */
  giteaUrl: string | undefined;
  /** `VIBEM_GITEA_OWNER`: organisation/user owning project repos; default: the admin token's user. */
  giteaOwner: string | undefined;
  /** `VIBEM_GITEA_TOKEN_SECRET`: vault secret with the Gitea admin token (default `GITEA_ADMIN_TOKEN`). */
  giteaTokenSecret: string;
  /**
   * `VIBEM_GITEA_TOKEN_FILE` (task VM-10): a file with a Gitea admin token, written by the bundled Gitea's first-run
   * provisioning; imported into the vault secret {@link giteaTokenSecret} at startup while that secret is missing.
   */
  giteaTokenFile?: string;
  /**
   * The bundled Gitea is in use (task VM-10): `VIBEM_GITEA_BUNDLED_URL` set, no `VIBEM_GITEA_URL` (an external Gitea
   * wins) and the provisioning's token file present — then `giteaUrl` is the bundled URL.
   */
  giteaBundled?: boolean;
  /**
   * `VIBEM_SETUP_CODE`: one-time first-run setup code (≥ 12 characters). Default: generated at startup and printed in
   * the log while no owner password exists (SPEC §12, task 239). Never log a configured code.
   */
  setupCode: string | undefined;
  /**
   * Default tool preinstall choice of the owner setup (`VIBEM_SETUP_TOOLS`: recommended | none | a,b; task 266) when
   * `POST /auth/setup` names none — the non-interactive compose/install path. Unset: recommended.
   */
  setupTools?: string;
}

export class EnvError extends Error {
  constructor(public readonly problems: string[]) {
    super(`invalid environment: ${problems.join('; ')}`);
    this.name = 'EnvError';
  }
}

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

/** Reads the master configuration from environment variables (VIBEM_*). Throws EnvError listing every problem. */
export function loadEnv(env: NodeJS.ProcessEnv = process.env): MasterEnv {
  const problems: string[] = [];

  const role = env.VIBEM_ROLE ?? 'master+node';
  if (!isRole(role)) problems.push(`VIBEM_ROLE must be master, node or master+node (got "${role}")`);

  const port = parseIntVar(env.VIBEM_PORT, DEFAULT_PORT, 'VIBEM_PORT', problems, 1, 65535);
  const shutdownTimeoutMs = parseIntVar(
    env.VIBEM_SHUTDOWN_TIMEOUT_MS,
    // Room for the in-process node to close workspace terminals (≤ 20 s, task 498).
    30_000,
    'VIBEM_SHUTDOWN_TIMEOUT_MS',
    problems,
    0,
    600_000,
  );

  const logLevel = env.VIBEM_LOG_LEVEL ?? 'info';
  if (!LOG_LEVELS.includes(logLevel)) problems.push(`VIBEM_LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);

  const dataDir = env.VIBEM_DATA_DIR?.trim() || '.data';
  const host = env.VIBEM_HOST?.trim() || '0.0.0.0';
  const dbPathRaw = env.VIBEM_DB_PATH?.trim();
  const trustedCidrs = parseList(env.VIBEM_TRUSTED_CIDRS);
  const trustedProxies = parseList(env.VIBEM_TRUSTED_PROXIES);
  for (const p of singleHostProblems(trustedCidrs)) problems.push(`VIBEM_TRUSTED_CIDRS: ${p}`);
  for (const p of cidrProblems(trustedProxies)) problems.push(`VIBEM_TRUSTED_PROXIES: ${p}`);
  const publicHosts = parseList(env.VIBEM_PUBLIC_HOSTS);
  const allowedOrigins = parseList(env.VIBEM_ALLOWED_ORIGINS);
  problems.push(...browserGuardProblems(publicHosts, allowedOrigins));

  const giteaTokenFile = env.VIBEM_GITEA_TOKEN_FILE?.trim() ? resolve(env.VIBEM_GITEA_TOKEN_FILE.trim()) : undefined;
  // Bundled Gitea (compose profile `gitea`, task VM-10): used when no external Gitea is configured and its first-run
  // provisioning has written the admin token (the profile is on); otherwise the master ignores it.
  const bundledUrl = env.VIBEM_GITEA_BUNDLED_URL?.trim() || undefined;
  const giteaBundled = !env.VIBEM_GITEA_URL?.trim() && !!bundledUrl && !!giteaTokenFile && existsSync(giteaTokenFile);
  const giteaUrl = env.VIBEM_GITEA_URL?.trim() || (giteaBundled ? bundledUrl : undefined);
  if (giteaUrl && !/^https?:\/\/[^\s/]+/.test(giteaUrl))
    problems.push(`${giteaBundled ? 'VIBEM_GITEA_BUNDLED_URL' : 'VIBEM_GITEA_URL'} must be an http(s) URL`);
  // Built-in hosting is the default of real installs (task 322): an explicit data dir (the images set /data). A bare
  // checkout (tests, `pnpm dev`) without one keeps `none` so nothing writes repos into the working tree.
  const gitProviderRaw =
    env.VIBEM_GIT_PROVIDER?.trim() || (giteaUrl ? 'gitea' : env.VIBEM_DATA_DIR?.trim() ? 'builtin' : 'none');
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(gitProviderRaw)) {
    problems.push(`VIBEM_GIT_PROVIDER must be a provider name such as gitea or none (got "${gitProviderRaw}")`);
  } else if (gitProviderRaw === 'gitea' && !giteaUrl) {
    problems.push('VIBEM_GIT_PROVIDER=gitea needs VIBEM_GITEA_URL');
  }
  const giteaOwner = env.VIBEM_GITEA_OWNER?.trim() || undefined;
  const giteaTokenSecret = env.VIBEM_GITEA_TOKEN_SECRET?.trim() || 'GITEA_ADMIN_TOKEN';

  const setupCode = env.VIBEM_SETUP_CODE?.trim() || undefined;
  if (setupCode && setupCode.replace(/[\s-]+/g, '').length < 12) {
    problems.push('VIBEM_SETUP_CODE must have at least 12 characters (spaces and dashes not counted)');
  }

  const setupTools = env.VIBEM_SETUP_TOOLS?.trim() || undefined;
  if (
    setupTools &&
    !/^(recommended|none|[a-z0-9][a-z0-9_-]{0,63}(\s*,\s*[a-z0-9][a-z0-9_-]{0,63})*)$/.test(setupTools)
  ) {
    problems.push(
      `VIBEM_SETUP_TOOLS must be recommended, none or a comma-separated list of tool names (got "${setupTools}")`,
    );
  }

  if (problems.length > 0) throw new EnvError(problems);
  const dataDirAbs = resolve(dataDir);
  const dbPath = !dbPathRaw
    ? join(dataDirAbs, 'vibemachine.db')
    : dbPathRaw === ':memory:'
      ? dbPathRaw
      : resolve(dbPathRaw);
  const previewHost = env.VIBEM_PREVIEW_HOST?.trim().toLowerCase().replace(/\.$/, '') || undefined;
  if (
    previewHost &&
    !/^(?=.{1,200}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(previewHost)
  ) {
    throw new EnvError([`VIBEM_PREVIEW_HOST must be a DNS name such as preview.vibem.lan (got ${previewHost})`]);
  }
  return {
    role: role as Role,
    dataDir: dataDirAbs,
    dbPath,
    nativeBundleDir: env.VIBEM_NATIVE_BUNDLE_DIR?.trim()
      ? resolve(env.VIBEM_NATIVE_BUNDLE_DIR.trim())
      : join(dataDirAbs, 'bundles'),
    port,
    host,
    logLevel,
    shutdownTimeoutMs,
    schedulerSeed: switchValue(env.VIBEM_SCHEDULER),
    schedulerLocked: switchValue(env.VIBEM_SCHEDULER_LOCK) === 'off',
    trustedCidrs,
    trustedProxies,
    publicHosts,
    allowedOrigins,
    masterKey: env.VIBEM_MASTER_KEY?.trim() || undefined,
    masterKeyFile: env.VIBEM_MASTER_KEY_FILE?.trim() ? resolve(env.VIBEM_MASTER_KEY_FILE.trim()) : undefined,
    gitProvider: gitProviderRaw,
    gitBaseUrl: (
      env.VIBEM_GIT_BASE_URL?.trim() ||
      env.VIBEM_RUN_MASTER_URL?.trim() ||
      `http://${localUrlHost(host)}:${port}`
    ).replace(/\/+$/, ''),
    giteaUrl,
    giteaOwner,
    giteaTokenSecret,
    ...(giteaTokenFile ? { giteaTokenFile } : {}),
    ...(giteaBundled ? { giteaBundled } : {}),
    setupCode,
    ...(setupTools ? { setupTools } : {}),
    ...(/^(?:1|true|yes)$/i.test(env.VIBEM_NODE_SECRETS_INSECURE?.trim() ?? '') ? { nodeSecretsInsecure: true } : {}),
    ...(Number(env.VIBEM_NODE_LOST_AFTER_S) > 0
      ? { nodeLostAfterMs: Math.max(30, Number(env.VIBEM_NODE_LOST_AFTER_S)) * 1000 }
      : {}),
    ...(env.VIBEM_DOCTOR_DELAY_S?.trim() && Number(env.VIBEM_DOCTOR_DELAY_S) >= 0
      ? { doctorStartDelayMs: Number(env.VIBEM_DOCTOR_DELAY_S) * 1000 }
      : {}),
    nodeTls: !/^(?:0|false|no|off)$/i.test(env.VIBEM_NODE_TLS?.trim() ?? ''),
    ...(previewHost ? { previewHost } : {}),
    ...(env.VIBEM_MCP_TOOLS?.trim() ? { mcpTools: env.VIBEM_MCP_TOOLS.trim() } : {}),
    ...(env.VIBEM_RUN_IMAGE?.trim() ? { runImage: env.VIBEM_RUN_IMAGE.trim() } : {}),
    ...(env.VIBEM_INSTALL_METHOD?.trim()
      ? { install: { method: env.VIBEM_INSTALL_METHOD.trim(), dir: env.VIBEM_INSTALL_DIR?.trim() || null } }
      : {}),
  };
}

/**
 * Host part of a URL that reaches this master locally: loopback for wildcard binds (0.0.0.0, ::), otherwise the
 * concrete bind address — a master bound to one IP does not listen on 127.0.0.1 (task 348). IPv6 gets brackets.
 */
function localUrlHost(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '') return '127.0.0.1';
  return host.includes(':') ? `[${host}]` : host;
}

/** Comma- or whitespace-separated list; empty entries are dropped. */
function parseList(raw: string | undefined): string[] {
  return (raw ?? '').split(/[\s,]+/).filter(Boolean);
}

function parseIntVar(
  raw: string | undefined,
  fallback: number,
  name: string,
  problems: string[],
  min: number,
  max: number,
): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    problems.push(`${name} must be an integer in ${min}..${max} (got "${raw}")`);
    return fallback;
  }
  return value;
}

/** An on/off env switch (`0`/`false`/`off` → off, `1`/`true`/`on` → on); null when unset or unrecognised. */
function switchValue(raw: string | undefined): 'on' | 'off' | null {
  const v = (raw ?? '').trim().toLowerCase();
  if (['0', 'false', 'off'].includes(v)) return 'off';
  if (['1', 'true', 'on'].includes(v)) return 'on';
  return null;
}
