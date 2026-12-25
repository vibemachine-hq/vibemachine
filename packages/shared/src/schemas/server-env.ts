/**
 * The server settings from the environment (VM-2847): every `VIBEM_*` variable the installation guide documents for
 * the master, in one list. It makes the table of `docs/INSTALL.md` (`serverEnvTable`, checked by `server-env.test.ts`)
 * and `GET /system/environment` (Settings › About), which adds the values in effect.
 */
import { z } from 'zod';
import { named } from './registry.js';

export interface ServerEnvVar {
  name: string;
  /** The value without the variable; null = nothing set. */
  default: string | null;
  /** The default outside Docker, when it is another one. */
  standaloneDefault?: string;
  /** What it does, in markdown (the table); the API sends {@link plainMeaning}. */
  meaning: string;
  /** Which installs read it; left out = all. */
  only?: 'docker' | 'standalone';
  /** Compose alone reads it, not the master: `VIBEM_COMPOSE_SETTINGS` / `_PROXY` of the compose files tell its value. */
  host?: 'compose' | 'proxy';
  /** Another variable that carries it into the master's process. */
  from?: string;
  /** Its value never leaves the master: only "set" or "not set". */
  secret?: true;
  /** Read once by a fresh install, not at every start. */
  firstStart?: true;
}

const vars: ServerEnvVar[] = [
  // Address and access
  { name: 'VIBEM_PORT', default: '3100', meaning: 'Port of the web UI and API on this machine.' },
  {
    name: 'VIBEM_HOST',
    default: '0.0.0.0',
    only: 'standalone',
    meaning: 'Address the master listens on; the default is every address of the machine.',
  },
  {
    name: 'VIBEM_RUN_MASTER_URL',
    default: null,
    meaning: 'URL run containers use to reach the master, e.g. `http://192.0.2.10:3100`.',
  },
  {
    name: 'VIBEM_PUBLIC_HOSTS',
    default: null,
    meaning:
      'Host names / IPs the master is reached by (e.g. `myagent.local,192.0.2.10`); they go into the node TLS certificate and allow trusted-network sign-in.',
  },
  {
    name: 'VIBEM_TRUSTED_CIDRS',
    default: null,
    meaning:
      'Addresses whose browsers are signed in as the owner without a password (e.g. `192.0.2.20/32`); empty = always ask.',
  },
  {
    name: 'VIBEM_TRUSTED_PROXIES',
    default: null,
    meaning:
      "Reverse proxies whose `X-Forwarded-For`/`-Proto` are honoured (a TLS proxy's address; the proxy override sets the bundled one's).",
  },
  {
    name: 'VIBEM_ALLOWED_ORIGINS',
    default: null,
    meaning: 'Extra browser origins allowed to use the API with cookies (a UI dev server).',
  },
  {
    name: 'VIBEM_PREVIEW_HOST',
    default: null,
    meaning:
      'Wildcard DNS name for app previews ([`PREVIEW-DNS.md`](PREVIEW-DNS.md)); empty = `<master ip>.sslip.io`. The setting `preview.host` wins over it.',
  },
  {
    name: 'VIBEM_NODE_SECRETS_INSECURE',
    default: null,
    meaning:
      '`1` sends session secrets also to nodes joined over plain `http://` (a trusted LAN or VPN only); needed on both sides.',
  },
  // HTTPS proxy
  {
    name: 'VIBEM_PROXY_DOMAIN',
    default: 'localhost',
    host: 'proxy',
    only: 'docker',
    meaning: 'HTTPS proxy (`docker-compose.proxy.yml`, section 7): host name or IP browsers use, several with commas.',
  },
  {
    name: 'VIBEM_PROXY_TLS',
    default: 'internal',
    host: 'proxy',
    only: 'docker',
    meaning: "HTTPS proxy: `internal` (Caddy's own CA) or a Let's Encrypt e-mail.",
  },
  {
    name: 'VIBEM_PROXY_HTTPS_PORT',
    default: '443',
    host: 'proxy',
    only: 'docker',
    meaning: 'HTTPS proxy: its HTTPS port on this machine.',
  },
  {
    name: 'VIBEM_PROXY_HTTP_PORT',
    default: '80',
    host: 'proxy',
    only: 'docker',
    meaning: 'HTTPS proxy: its HTTP port on this machine; it only redirects to HTTPS.',
  },
  {
    name: 'VIBEM_PROXY_SUBNET',
    default: '172.30.250.0/29',
    host: 'proxy',
    only: 'docker',
    meaning:
      'HTTPS proxy: subnet of its network with the master; change it together with `VIBEM_PROXY_IP` when it is taken.',
  },
  {
    name: 'VIBEM_PROXY_IP',
    default: '172.30.250.6',
    host: 'proxy',
    only: 'docker',
    meaning: 'HTTPS proxy: its address in that subnet, which the master trusts.',
  },
  // Machine
  {
    name: 'VIBEM_ROLE',
    default: 'master+node',
    meaning: '`master` alone runs no sessions on this machine.',
  },
  {
    name: 'VIBEM_NODE_NAME',
    default: 'master',
    standaloneDefault: '<host name>',
    meaning: "Name of the master's own node; a standalone install takes the machine's name.",
  },
  {
    name: 'VIBEM_NODE_DATA_DIR',
    default: '/var/lib/vibemachine/node',
    only: 'docker',
    from: 'VIBEM_NODE_DATA',
    meaning: 'Host directory of the in-process node (accounts, tools, workspaces, caches).',
  },
  {
    name: 'VIBEM_MEM_LIMIT',
    default: '512m',
    host: 'compose',
    only: 'docker',
    meaning: 'Memory limit of the master container (master + in-process node; the JavaScript heap follows it).',
  },
  {
    name: 'VIBEM_UID',
    default: '1000',
    host: 'compose',
    only: 'docker',
    meaning:
      'User the master (and its runs) run as; owner of the node data directory. Any uid works: the image adds a passwd entry for it (needed by ssh).',
  },
  {
    name: 'VIBEM_GID',
    default: '1000',
    host: 'compose',
    only: 'docker',
    meaning: 'Group the master (and its runs) run as.',
  },
  {
    name: 'VIBEM_DOCKER_GID',
    default: '0',
    host: 'compose',
    only: 'docker',
    meaning: 'Group id of `/var/run/docker.sock` on the host (`stat -c %g /var/run/docker.sock`).',
  },
  {
    name: 'VIBEM_HOST_RUNTIME',
    default: 'auto',
    only: 'standalone',
    meaning: '`off` = no runs directly on this machine; `auto` offers them where the service may start them.',
  },
  {
    name: 'VIBEM_HOST_RUN_USER',
    default: 'vibem',
    only: 'standalone',
    meaning: 'System user of runs directly on this machine, when the service runs as root.',
  },
  // Images
  {
    name: 'VIBEM_TAG',
    default: 'dev',
    host: 'compose',
    only: 'docker',
    meaning:
      'Tag of the `vibemachine` image the compose file builds and runs; required with `docker-compose.release.yml`, there the published tag to pull (`vX.Y.Z`, `latest`, `main`, `nightly`, `X.Y.Z-nightly.YYYYMMDD[.N]`, `sha-<short>`), for the run image too.',
  },
  {
    name: 'VIBEM_REGISTRY',
    default: 'ghcr.io/vibemachine-hq',
    host: 'compose',
    only: 'docker',
    meaning: 'Release overlay only: where the `vibemachine` and `vibemachine-run` images are pulled from (a mirror).',
  },
  {
    name: 'VIBEM_IMAGE',
    default: '<VIBEM_REGISTRY>/vibemachine:<VIBEM_TAG>',
    only: 'docker',
    meaning:
      'Release overlay only: the whole master/node image reference, e.g. pinned by digest (`…/vibemachine:v0.5.2@sha256:…`).',
  },
  {
    name: 'VIBEM_RUN_IMAGE',
    default: 'vibemachine-run:latest',
    meaning:
      'Run image of the sessions; released versions use `ghcr.io/vibemachine-hq/vibemachine-run` of their own version.',
  },
  // Secrets and setup
  {
    name: 'VIBEM_MASTER_KEY_FILE',
    default: '<data dir>/master.key',
    meaning:
      'Secrets vault key file (generated on first start; `/data/master.key` in Docker); keep a copy when you supply your own.',
  },
  {
    name: 'VIBEM_MASTER_KEY',
    default: null,
    secret: true,
    meaning:
      'The vault key itself (32 bytes, hex or base64) instead of a file; the file is safer, as the environment shows in `docker inspect`.',
  },
  {
    name: 'VIBEM_SETUP_CODE',
    default: null,
    secret: true,
    firstStart: true,
    meaning:
      'One-time code of the first-run setup (12+ characters); without it the master makes one and prints it in its log.',
  },
  {
    name: 'VIBEM_SETUP_TOOLS',
    default: 'recommended',
    firstStart: true,
    meaning:
      'Tools every node preinstalls, unless the setup chooses: `recommended`, `none` or a list such as `codex,playwright`.',
  },
  // Work and upkeep
  {
    name: 'VIBEM_SCHEDULER',
    default: '1',
    firstStart: true,
    meaning: '`0` starts a fresh install with the scheduler off (Settings wins afterwards).',
  },
  {
    name: 'VIBEM_SCHEDULER_LOCK',
    default: null,
    meaning: '`off` keeps the scheduler off, whatever Settings says.',
  },
  {
    name: 'VIBEM_NODE_LOST_AFTER_S',
    default: '600',
    meaning:
      'Seconds a node may be unreachable before its runs are given up and their tasks go back to ready (at least 30).',
  },
  {
    name: 'VIBEM_GITEA_URL',
    default: null,
    meaning:
      'An existing Gitea for project repos; its admin token is the vault secret `GITEA_ADMIN_TOKEN` (`vibem secret set GITEA_ADMIN_TOKEN`).',
  },
  {
    name: 'VIBEM_GITEA_OWNER',
    default: null,
    meaning: "Owner of the repos on that Gitea; empty = the admin token's user.",
  },
  {
    name: 'VIBEM_GITLEAKS',
    default: 'gitleaks',
    only: 'standalone',
    meaning: 'The gitleaks program that scans mirrors before a push; the services set the one the release brings.',
  },
  {
    name: 'VIBEM_NATIVE_BUNDLE_DIR',
    default: '<data dir>/bundles',
    only: 'standalone',
    meaning: 'Release bundles the master serves to `vibem self-update` of its nodes.',
  },
  { name: 'VIBEM_LOG_LEVEL', default: 'info', meaning: '`debug`, `info`, `warn` or `error`.' },
  {
    name: 'VIBEM_DB_TIMING',
    default: '1',
    meaning:
      "`0` turns off the master's database query timing (write/read latency, slow statements in `vibem admin db stats`).",
  },
];
export const SERVER_ENV: readonly ServerEnvVar[] = vars;

/** The meaning without markdown: `code` and [links](x) as their text. */
export function plainMeaning(md: string): string {
  return md.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/`/g, '');
}

/** The table of `docs/INSTALL.md` › Environment variables. */
export function serverEnvTable(): string {
  const where = { docker: ' Docker only.', standalone: ' Standalone only.' };
  const rows = SERVER_ENV.map(
    (v) =>
      `| \`${v.name}\` | ${v.default === null ? '—' : `\`${v.default}\``} | ${v.meaning.replace(/\|/g, '\\|')}${v.only ? where[v.only] : ''} |`,
  );
  return ['| Variable | Default | Meaning |', '| --- | --- | --- |', ...rows].join('\n');
}

export const SERVER_INSTALLS = ['docker', 'standalone', 'macos', 'sources'] as const;

export const ServerSetting = named(
  'ServerSetting',
  z.object({
    name: z.string(),
    /** The value in effect; passwords and tokens in URLs masked. null = nothing set, or see `state` and `secret`. */
    value: z.string().nullable(),
    default: z.string().nullable(),
    /**
     * `default`: not set, or set to the default; `unknown`: Docker Compose reads it and this compose file does not tell
     * the master (one from before VM-2847); `unused`: it belongs to the HTTPS proxy, which is not in use.
     */
    state: z.enum(['set', 'default', 'unknown', 'unused']),
    /** Only whether it is set is told: `value` is always null. */
    secret: z.boolean(),
    meaning: z.string(),
    /** When a change counts: after a restart of the master, or only on a fresh install. */
    applies: z.enum(['restart', 'first_start']),
  }),
);
export type ServerSetting = z.infer<typeof ServerSetting>;

export const ServerEnvironment = named(
  'ServerEnvironment',
  z.object({
    install: z.enum(SERVER_INSTALLS),
    /** Where the variables are written; null = the shell that starts the master. */
    file: z.string().nullable(),
    /** The command that restarts the master with them. */
    command: z.string().nullable(),
    /** What to mind when changing the file. */
    note: z.string().nullable(),
    items: z.array(ServerSetting),
  }),
  "The master's settings from the environment, as read at its start (VM-2847)",
);
export type ServerEnvironment = z.infer<typeof ServerEnvironment>;
