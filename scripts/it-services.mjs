#!/usr/bin/env node
// Self-hosted services for integration tests (SPEC §17.44.9 item 2, task VM-822): starts throwaway containers of the
// services integrations talk to, waits until they answer, provisions a test identity and hands the test its address
// and credentials as env vars.
//
//   node scripts/it-services.mjs ls                              the catalog (memory, heavy, privileged, notes)
//   node scripts/it-services.mjs up <svc...> [--env-file F]      start, wait, provision; prints `export VAR=…` lines
//   node scripts/it-services.mjs down <svc...> | --all           remove them (and the run's network once empty)
//   node scripts/it-services.mjs run <svc...> -- <command...>    up, run the command with the env, always down
//   options: --heavy (allow services marked heavy: GitLab CE, Harbor — on demand, from a runbook that reserves them,
//            requires.resources; in a run every service must fit its Docker-in-run budget, VIBEM_DOCKER_MEM_MB /
//            VIBEM_DOCKER_MAX_PIDS, task VM-860)
//
// Inside a run with Docker-in-run (VIBEM_RUN_ID set, DOCKER_HOST = the run's socket proxy; scripts/it-docker.sh) a
// published port would bind to the host, out of reach: the services join a network of their own
// (`vibem-test-svc-<run suffix>`, the node attaches the run container to it) and are reached by container name on
// their native port. On the host they publish their test port (3101–3119) on 127.0.0.1. Every container is named
// `vibem-test-<svc>[-<run suffix>]`, memory- and pids-capped, without a restart policy and labelled
// `it-service.vibemachine`, so `down --all` finds exactly them.
//
// Env per service: VIBEM_IT_<SVC>_URL (http services), _HOST, _PORT, plus what its provisioning adds (tokens of
// throwaway test users; listed in `ls`). Gitea keeps the names of scripts/gitea-it.sh, so
// `node scripts/it-services.mjs run gitea -- pnpm vitest run packages/master/test/gitea.it.test.ts` works too.
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import net from 'node:net';
import { pathToFileURL } from 'node:url';

const RUN_SUFFIX = process.env.VIBEM_RUN_ID ? process.env.VIBEM_RUN_ID.slice(-8).toLowerCase() : '';
/**
 * In a run with Docker-in-run: DOCKER_HOST is the run's proxy socket (since VM-1661 unix:///run/vibem-docker/docker.sock,
 * before it unix:///var/run/docker.sock; VM-1843: the exact old path missed the new one).
 */
export const inRun = (env = process.env) =>
  Boolean(env.VIBEM_RUN_ID) && String(env.DOCKER_HOST ?? '').startsWith('unix://');
export const IN_RUN = inRun();
const LABEL = 'it-service.vibemachine'; // the run's Docker proxy reserves the vibem.* labels

/** GitLab CE's container registry (VM-1220): its port in the container and, on the host, its published test port. */
const GITLAB_REGISTRY_PORT = 5050;
const GITLAB_REGISTRY_TEST_PORT = 3103;
/** The registry's address next to GitLab's own `url` (same host: the container name in runs, 127.0.0.1 on the host). */
export function gitlabRegistryUrl(url) {
  const host = new URL(url).hostname;
  return `http://${host}:${IN_RUN ? GITLAB_REGISTRY_PORT : GITLAB_REGISTRY_TEST_PORT}`;
}

const pw = () => `${randomBytes(18).toString('base64url')}Aa1`;

/** Gitea and Forgejo share their admin CLI and API; `bin` is the CLI inside the image. */
function giteaLike(bin, envPrefix) {
  const env = (url, port) => ({
    [`${envPrefix}__security__INSTALL_LOCK`]: 'true',
    [`${envPrefix}__database__DB_TYPE`]: 'sqlite3',
    [`${envPrefix}__server__HTTP_PORT`]: String(port),
    [`${envPrefix}__server__ROOT_URL`]: `${url}/`,
    [`${envPrefix}__server__DISABLE_SSH`]: 'true',
    [`${envPrefix}__service__DISABLE_REGISTRATION`]: 'true',
    [`${envPrefix}__mailer__ENABLED`]: 'false',
    [`${envPrefix}__log__LEVEL`]: 'Warn',
    [`${envPrefix}__webhook__ALLOWED_HOST_LIST`]: '*',
    [`${envPrefix}__webhook__DELIVER_TIMEOUT`]: '10',
  });
  const provision = async (ctx) => {
    const cli = (...args) => ctx.exec(['-u', 'git'], [bin, ...args]);
    const password = pw();
    cli(
      'admin',
      'user',
      'create',
      '--admin',
      '--username',
      'vibem-admin',
      '--password',
      password,
      '--email',
      'admin@vibemachine.invalid',
      '--must-change-password=false',
    );
    const token = cli(
      'admin',
      'user',
      'generate-access-token',
      '--username',
      'vibem-admin',
      '--token-name',
      'it',
      '--scopes',
      'all',
      '--raw',
    ).trim();
    const res = await fetch(`${ctx.url}/api/v1/orgs`, {
      method: 'POST',
      headers: { authorization: `token ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'vibem-it', visibility: 'private' }),
    });
    if (!res.ok) throw new Error(`creating the test organisation answered ${res.status}`);
    cli(
      'admin',
      'user',
      'create',
      '--username',
      'vibem-user',
      '--password',
      password,
      '--email',
      'user@vibemachine.invalid',
      '--must-change-password=false',
    );
    const userToken = cli(
      'admin',
      'user',
      'generate-access-token',
      '--username',
      'vibem-user',
      '--token-name',
      'it',
      '--raw',
      '--scopes',
      'write:repository,write:user,write:issue',
    ).trim();
    // A read-only token of the regular user: the adapter contract's missing_scopes scenario (VM-829).
    const scopedToken = cli(
      'admin',
      'user',
      'generate-access-token',
      '--username',
      'vibem-user',
      '--token-name',
      'it-read',
      '--raw',
      '--scopes',
      'read:repository,read:user',
    ).trim();
    return {
      TOKEN: token,
      OWNER: 'vibem-it',
      USER_TOKEN: userToken,
      SCOPED_TOKEN: scopedToken,
      CALLBACK_HOST: ctx.callbackHost(),
    };
  };
  return { env, provision };
}

const gitea = giteaLike('gitea', 'GITEA');
const forgejo = giteaLike('forgejo', 'FORGEJO');

/**
 * Harbor (task VM-1177): one pinned release from its goharbor images, without the installer's bind mounts. Harbor's
 * own `prepare` tool writes the component configs into a named volume (`…-cfg`) and its secrets into another
 * (`…-data`, also the registry storage and the database); each component mounts the files it needs from them with
 * `volume-subpath` (Docker ≥ 26). The components join a network of their own under the names the configs use
 * (`core`, `registry`, `postgresql`, …); the proxy is the service's container (`vibem-test-harbor[-<run>]`), the only
 * one reached from outside. Measured idle: ~180 MB in all; the caps add up to {@link SERVICES}.harbor.memory.
 */
export const HARBOR_VERSION = process.env.VIBEM_TEST_HARBOR_VERSION ?? 'v2.11.2';
/** Component → [network alias, memory cap, pids cap, image]; `proxy` is started last and is the service container. */
export const HARBOR_COMPONENTS = {
  db: ['postgresql', '320m', 128, 'harbor-db'],
  redis: ['redis', '48m', 64, 'redis-photon'],
  reg: ['registry', '128m', 128, 'registry-photon'],
  registryctl: ['registryctl', '64m', 64, 'harbor-registryctl'],
  core: ['core', '320m', 128, 'harbor-core'],
  portal: ['portal', '32m', 32, 'harbor-portal'],
  jobservice: ['jobservice', '192m', 128, 'harbor-jobservice'],
  proxy: ['proxy', '48m', 64, 'nginx-photon'],
};
const harborNames = () => {
  const sfx = RUN_SUFFIX ? `-${RUN_SUFFIX}` : '';
  return {
    network: `vibem-test-harbor-net${sfx}`,
    cfg: `vibem-test-harbor-cfg${sfx}`,
    data: `vibem-test-harbor-data${sfx}`,
    // The proxy is the service's container; the others get the component in the name before the run suffix, so
    // `down --all` (run suffix at the end; on the host no 8-character last segment) finds them.
    container: (c) => (c === 'proxy' ? containerName('harbor') : `vibem-test-harbor-${c}${sfx}`),
  };
};

/** The `harbor.yml` Harbor's prepare reads: plain HTTP on `host:port`, no Trivy, jobs logged to stdout. */
export function harborConfig({ host, port, adminPassword, dbPassword }) {
  return [
    `hostname: ${host}`,
    'http:',
    `  port: ${port}`,
    `harbor_admin_password: ${JSON.stringify(adminPassword)}`,
    'database:',
    `  password: ${JSON.stringify(dbPassword)}`,
    '  max_idle_conns: 5',
    '  max_open_conns: 20',
    'data_volume: /data',
    'trivy:',
    '  skip_update: true',
    '  skip_java_db_update: true',
    '  offline_scan: true',
    'jobservice:',
    '  max_job_workers: 2',
    '  job_loggers:',
    '    - STD_OUTPUT',
    '  logger_sweeper_duration: 1',
    'notification:',
    '  webhook_job_max_retry: 3',
    '  webhook_job_http_client_timeout: 3',
    'log:',
    '  level: warning',
    '  local:',
    '    rotate_count: 2',
    '    rotate_size: 50M',
    '    location: /var/log/harbor',
    `_version: ${HARBOR_VERSION.replace(/^v/, '').replace(/\.\d+$/, '.0')}`,
    'upload_purging:',
    '  enabled: false',
    'cache:',
    '  enabled: false',
    '',
  ].join('\n');
}

/**
 * `docker create` arguments of one component: its mounts from the two volumes (as in Harbor's generated compose file),
 * env files read from the config volume (`env`), caps, the network alias. The portal's nginx.conf goes in as its
 * directory: a file subpath onto a file the image has fails.
 */
export function harborComponentArgs(c, { env = {}, publish = null } = {}) {
  const n = harborNames();
  const [alias, memory, pids, image] = HARBOR_COMPONENTS[c];
  const cfg = (sub, dst) => ['--mount', `type=volume,src=${n.cfg},dst=${dst},volume-subpath=${sub}`];
  const data = (sub, dst) => ['--mount', `type=volume,src=${n.data},dst=${dst},volume-subpath=${sub}`];
  const trust = cfg('shared/trust-certificates', '/harbor_cust_cert');
  const mounts = {
    db: data('database', '/var/lib/postgresql/data'),
    redis: data('redis', '/var/lib/redis'),
    reg: [
      ...data('registry', '/storage'),
      ...cfg('registry', '/etc/registry'),
      ...data('secret/registry/root.crt', '/etc/registry/root.crt'),
      ...trust,
    ],
    registryctl: [
      ...data('registry', '/storage'),
      ...cfg('registry', '/etc/registry'),
      ...cfg('registryctl/config.yml', '/etc/registryctl/config.yml'),
      ...trust,
    ],
    core: [
      ...data('ca_download', '/etc/core/ca'),
      '--mount',
      `type=volume,src=${n.data},dst=/data`,
      ...cfg('core/certificates', '/etc/core/certificates'),
      ...cfg('core/app.conf', '/etc/core/app.conf'),
      ...data('secret/core/private_key.pem', '/etc/core/private_key.pem'),
      ...data('secret/keys/secretkey', '/etc/core/key'),
      ...trust,
    ],
    portal: cfg('portal', '/etc/harbor-portal'),
    jobservice: [
      ...data('job_logs', '/var/log/jobs'),
      ...cfg('jobservice/config.yml', '/etc/jobservice/config.yml'),
      ...trust,
    ],
    proxy: [...cfg('nginx', '/etc/nginx'), ...trust],
  }[c];
  return [
    'create',
    '--name',
    n.container(c),
    '--label',
    `${LABEL}=harbor`,
    '--network',
    n.network,
    '--network-alias',
    alias,
    '--memory',
    memory,
    '--memory-swap',
    memory,
    '--pids-limit',
    String(pids),
    ...(c === 'db' ? ['--shm-size', '128m'] : []),
    ...(publish ? ['-p', publish] : []),
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...mounts,
    `goharbor/${image}:${HARBOR_VERSION}`,
    ...(c === 'portal' ? ['nginx', '-c', '/etc/harbor-portal/nginx.conf', '-g', 'daemon off;'] : []),
  ];
}

/** `KEY=value` lines of a generated env file → an object (comments and blanks skipped). */
export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2];
  }
  return out;
}

function harborHealth(name) {
  try {
    const s = JSON.parse(docker(['inspect', '--format', '{{json .State}}', name]));
    if (!s.Running) return 'exited';
    return s.Health?.Status ?? 'running';
  } catch {
    return 'gone';
  }
}

async function harborWaitHealthy(c, seconds) {
  const name = harborNames().container(c);
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const h = harborHealth(name);
    if (h === 'healthy') return;
    if (h === 'exited' || h === 'gone' || Date.now() > deadline) {
      throw new Error(`harbor ${c} is ${h === 'exited' || h === 'gone' ? h : `not healthy after ${seconds} s (${h})`}`);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
}

const harborStack = {
  /** Generates the configs and starts the components in dependency order; the proxy last. */
  async start({ host, port, prep }) {
    const n = harborNames();
    harborStack.stop();
    docker(['network', 'create', '--label', `${LABEL}=network`, n.network]);
    for (const v of [n.cfg, n.data]) docker(['volume', 'create', '--label', `${LABEL}=harbor`, v]);
    const yml = Buffer.from(
      harborConfig({ host, port, adminPassword: prep.secrets.ADMIN_PASSWORD, dbPassword: prep.dbPassword }),
    ).toString('base64');
    const prepName = `vibem-test-harbor-prep-${randomBytes(4).toString('hex')}`;
    docker([
      'create',
      '--name',
      prepName,
      '--label',
      `${LABEL}=harbor`,
      '--memory',
      '256m',
      '--memory-swap',
      '256m',
      '--pids-limit',
      '64',
      '-v',
      `${n.cfg}:/config`,
      '-v',
      `${n.data}:/data`,
      '--entrypoint',
      'sh',
      `goharbor/prepare:${HARBOR_VERSION}`,
      '-c',
      `mkdir -p /input /compose_location && echo ${yml} | base64 -d > /input/harbor.yml && cd /usr/src/app && python3 main.py prepare >/tmp/prepare.log 2>&1 || { tail -20 /tmp/prepare.log; exit 1; }; for f in core db jobservice registryctl; do printf '\\n### %s\\n' "$f"; cat /config/$f/env; done`,
    ]);
    let envs;
    try {
      envs = docker(['start', '-a', prepName], { maxBuffer: 1 << 20 });
    } finally {
      removeContainer(prepName);
    }
    const envOf = Object.fromEntries(
      envs
        .split(/^### /m)
        .filter(Boolean)
        .map((part) => {
          const [head, ...rest] = part.split('\n');
          return [head.trim(), parseEnvFile(rest.join('\n'))];
        }),
    );
    const start = (c, opts = {}) => {
      docker(harborComponentArgs(c, opts));
      docker(['start', harborNames().container(c)]);
    };
    start('db', { env: envOf.db });
    start('redis');
    start('reg');
    start('registryctl', { env: envOf.registryctl });
    await harborWaitHealthy('db', 120);
    await harborWaitHealthy('redis', 60);
    start('core', { env: envOf.core });
    start('portal');
    await harborWaitHealthy('core', 240);
    start('jobservice', { env: envOf.jobservice });
    start('proxy', IN_RUN ? {} : { publish: `127.0.0.1:${port}:${port}` });
  },
  /** Removes the components, the volumes and the network (none of them may be there). */
  stop() {
    const n = harborNames();
    for (const c of Object.keys(HARBOR_COMPONENTS)) removeContainer(n.container(c));
    for (const v of [n.cfg, n.data]) {
      try {
        docker(['volume', 'rm', '-f', v]);
      } catch {
        /* not there */
      }
    }
    try {
      docker(['network', 'rm', n.network]);
    } catch {
      /* not there */
    }
  },
  /** The proxy's last log lines, for a failed start. */
  logs() {
    return Object.keys(HARBOR_COMPONENTS)
      .filter((c) => harborHealth(harborNames().container(c)) !== 'healthy')
      .map((c) => {
        try {
          return `--- ${c}\n${docker(['logs', '--tail', '15', harborNames().container(c)], { stdio: ['ignore', 'pipe', 'pipe'] })}`;
        } catch {
          return `--- ${c}: no logs`;
        }
      })
      .join('\n');
  },
};

/**
 * Harbor's test identity (VM-1177): project `vibem` and two project robots — `rw` (repository pull, push, delete, list
 * plus artifact read/list/delete and tag list, which listing and deleting artifacts need) and `ro` (pull) — both with
 * project read, which the harbor adapter's Test needs for `GET /projects/<name>` (a robot without it gets 403 there).
 * Robot names come back as `robot$vibem+rw`.
 */
async function harborProvision(ctx, prep) {
  const api = `${ctx.url}/api/v2.0`;
  const auth = `Basic ${Buffer.from(`admin:${prep.secrets.ADMIN_PASSWORD}`).toString('base64')}`;
  const post = async (path, body) => {
    const res = await fetch(`${api}${path}`, {
      method: 'POST',
      headers: { authorization: auth, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`harbor POST ${path} answered ${res.status}: ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : {};
  };
  await post('/projects', { project_name: 'vibem', public: false });
  const robot = async (name, access) =>
    post('/robots', {
      name,
      level: 'project',
      duration: -1,
      permissions: [
        {
          kind: 'project',
          namespace: 'vibem',
          access: [
            { resource: 'project', action: 'read' },
            ...access.map(([resource, action]) => ({ resource, action })),
          ],
        },
      ],
    });
  const rw = await robot('rw', [
    ['repository', 'pull'],
    ['repository', 'push'],
    ['repository', 'delete'],
    ['repository', 'list'],
    // Listing and deleting a repository's artifacts are permissions of their own in Harbor (403 without them).
    ['artifact', 'read'],
    ['artifact', 'list'],
    ['artifact', 'delete'],
    ['tag', 'list'],
  ]);
  const ro = await robot('ro', [['repository', 'pull']]);
  return {
    PROJECT: 'vibem',
    USER: rw.name,
    PASSWORD: rw.secret,
    SCOPED_USER: ro.name,
    SCOPED_PASSWORD: ro.secret,
    ADMIN_PASSWORD: prep.secrets.ADMIN_PASSWORD,
  };
}

/**
 * The catalog. `port` = the service's own port, `testPort` = its port on the host (3101–3119), `ready` = an HTTP path
 * that answers when it is up (`tcp` = a TCP connect suffices), `provision` = test identity → extra env.
 * `privileged` services cannot start in runs (the run's Docker proxy refuses them): use a test machine
 * (`vibem test-machine create`, task VM-534). `heavy` ones need --heavy (on demand on a node that fits them, VM-860).
 */
export const SERVICES = {
  gitea: {
    image: process.env.VIBEM_TEST_GITEA_IMAGE ?? 'gitea/gitea:1.22',
    port: 3000,
    testPort: 3118,
    memory: '512m',
    pids: 256,
    ready: '/api/v1/version',
    env: gitea.env,
    provision: gitea.provision,
    exports:
      'URL, TOKEN (admin), OWNER (org vibem-it), USER_TOKEN (regular user), SCOPED_TOKEN (read-only), CALLBACK_HOST',
  },
  forgejo: {
    image: process.env.VIBEM_TEST_FORGEJO_IMAGE ?? 'codeberg.org/forgejo/forgejo:9',
    port: 3000,
    testPort: 3111,
    memory: '512m',
    pids: 256,
    ready: '/api/v1/version',
    env: forgejo.env,
    provision: forgejo.provision,
    exports: 'URL, TOKEN, OWNER, USER_TOKEN, SCOPED_TOKEN, CALLBACK_HOST (as gitea)',
  },
  registry: {
    image: process.env.VIBEM_TEST_REGISTRY_IMAGE ?? 'registry:2',
    port: 5000,
    testPort: 3112,
    memory: '128m',
    pids: 64,
    ready: { path: '/v2/', status: [200, 401] },
    // htpasswd auth (bcrypt, made by httpd's htpasswd in a one-shot container) written by the entrypoint: no bind
    // mount and no `docker cp`, which the run's proxy may refuse.
    prepare: () => {
      const password = pw();
      const line = oneShot('httpd:2.4-alpine', ['htpasswd', '-Bbn', 'vibem', password]).trim();
      return { secrets: { USER: 'vibem', PASSWORD: password }, htpasswd: line };
    },
    args: () => ['--entrypoint', 'sh'],
    cmd: (prep) => [
      '-c',
      `mkdir -p /auth && printf '%s\\n' '${prep.htpasswd}' > /auth/htpasswd && exec registry serve /etc/docker/registry/config.yml`,
    ],
    env: (_url, port) => ({
      REGISTRY_HTTP_ADDR: `:${port}`,
      REGISTRY_AUTH: 'htpasswd',
      REGISTRY_AUTH_HTPASSWD_REALM: 'vibem-test',
      REGISTRY_AUTH_HTPASSWD_PATH: '/auth/htpasswd',
      REGISTRY_STORAGE_DELETE_ENABLED: 'true',
    }),
    provision: (_ctx, prep) => prep.secrets,
    exports: 'URL, USER, PASSWORD (htpasswd basic auth; delete enabled)',
  },
  ntfy: {
    image: process.env.VIBEM_TEST_NTFY_IMAGE ?? 'binwiederhier/ntfy:v2.11.0',
    port: 80,
    testPort: 3116,
    memory: '64m',
    pids: 64,
    ready: '/v1/health',
    // Auth on with read-write default access (anonymous publishing still works, task 289); VM-838 provisions a writer
    // with an access token and a read-only user for the notify contract.
    cmd: (_p, port) => [
      'serve',
      '--listen-http',
      `:${port}`,
      '--auth-file',
      '/tmp/ntfy-user.db',
      '--auth-default-access',
      'read-write',
    ],
    provision: (ctx) => {
      const user = (name, password) =>
        ctx.exec(
          ['-e', `NTFY_PASSWORD=${password}`, '-e', 'NTFY_AUTH_FILE=/tmp/ntfy-user.db'],
          ['ntfy', 'user', 'add', name],
        );
      const access = (...args) => ctx.exec(['-e', 'NTFY_AUTH_FILE=/tmp/ntfy-user.db'], ['ntfy', 'access', ...args]);
      const writerPassword = pw();
      const readerPassword = pw();
      user('vibem-writer', writerPassword);
      user('vibem-reader', readerPassword);
      access('vibem-writer', 'vibem-*', 'rw');
      access('vibem-reader', 'vibem-*', 'ro');
      const out = ctx.exec(
        ['-e', 'NTFY_AUTH_FILE=/tmp/ntfy-user.db'],
        ['sh', '-c', 'ntfy token add vibem-writer 2>&1'],
      );
      const token = /\b(tk_[A-Za-z0-9]+)/.exec(String(out))?.[1] ?? '';
      if (!token) throw new Error(`ntfy token add printed no token: ${String(out).slice(0, 200)}`);
      return {
        TOKEN: token,
        USER: 'vibem-writer',
        PASSWORD: writerPassword,
        READER: 'vibem-reader',
        READER_PASSWORD: readerPassword,
      };
    },
    exports: 'URL, TOKEN (writer on vibem-*), USER/PASSWORD (writer), READER/READER_PASSWORD (read-only)',
  },
  conduit: {
    image: process.env.VIBEM_TEST_CONDUIT_IMAGE ?? 'matrixconduit/matrix-conduit:v0.9.0',
    port: 6167,
    testPort: 3110,
    memory: '256m',
    pids: 128,
    ready: '/_matrix/client/versions',
    env: (_url, port) => ({
      CONDUIT_SERVER_NAME: 'conduit.example.com',
      CONDUIT_DATABASE_PATH: '/var/lib/matrix-conduit/',
      CONDUIT_DATABASE_BACKEND: 'rocksdb',
      CONDUIT_PORT: String(port),
      CONDUIT_ADDRESS: '0.0.0.0',
      CONDUIT_ALLOW_REGISTRATION: 'true',
      CONDUIT_ALLOW_FEDERATION: 'false',
      CONDUIT_CONFIG: '',
      CONDUIT_MAX_REQUEST_SIZE: '20000000',
      CONDUIT_TRUSTED_SERVERS: '[]',
    }),
    exports: 'URL (open registration for test users)',
  },
  mailpit: {
    image: process.env.VIBEM_TEST_MAILPIT_IMAGE ?? 'axllent/mailpit:v1.21',
    port: 8025,
    testPort: 3109,
    memory: '64m',
    pids: 64,
    ready: '/api/v1/info',
    env: () => ({ MP_SMTP_BIND_ADDR: '0.0.0.0:1025' }),
    provision: (ctx) => ({ SMTP_HOST: ctx.host, SMTP_PORT: IN_RUN ? '1025' : 'n/a (in runs only)' }),
    exports: 'URL (web/API), SMTP_HOST, SMTP_PORT',
  },
  vault: {
    image: process.env.VIBEM_TEST_VAULT_IMAGE ?? 'hashicorp/vault:1.17',
    port: 8200,
    testPort: 3108,
    memory: '256m',
    pids: 128,
    ready: '/v1/sys/health',
    prepare: () => ({ secrets: { TOKEN: pw() } }),
    cmd: () => ['server', '-dev'],
    env: (_url, port, prep) => ({
      VAULT_DEV_ROOT_TOKEN_ID: prep.secrets.TOKEN,
      VAULT_DEV_LISTEN_ADDRESS: `0.0.0.0:${port}`,
      SKIP_SETCAP: '1',
    }),
    provision: (_ctx, prep) => prep.secrets,
    exports: 'URL, TOKEN (dev-mode root token)',
  },
  portainer: {
    image: process.env.VIBEM_TEST_PORTAINER_IMAGE ?? 'portainer/portainer-ce:2.21.4',
    port: 9000,
    testPort: 3107,
    memory: '256m',
    pids: 128,
    ready: '/api/system/status',
    exports: 'URL (create the admin through POST /api/users/admin/init within 5 minutes)',
  },
  sshd: {
    image: process.env.VIBEM_TEST_SSHD_IMAGE ?? 'lscr.io/linuxserver/openssh-server:9.7_p1-r4-ls172',
    port: 2222,
    testPort: 3117,
    memory: '64m',
    pids: 64,
    ready: 'tcp',
    prepare: () => ({ secrets: { USER: 'vibem', PASSWORD: pw() } }),
    env: (_u, _p, prep) => ({
      PUID: '1000',
      PGID: '1000',
      USER_NAME: prep.secrets.USER,
      USER_PASSWORD: prep.secrets.PASSWORD,
      PASSWORD_ACCESS: 'true',
    }),
    provision: (_ctx, prep) => prep.secrets,
    exports: 'HOST, PORT, USER, PASSWORD',
  },
  dind: {
    image: 'docker:27-dind',
    port: 2375,
    testPort: 3106,
    memory: '1g',
    pids: 1024,
    ready: 'tcp',
    privileged: true,
    exports: 'HOST, PORT (tcp, no TLS)',
  },
  kind: {
    image: 'kindest/node:v1.31.2',
    port: 6443,
    testPort: 3105,
    memory: '2g',
    pids: 2048,
    ready: 'tcp',
    privileged: true,
    exports: 'HOST, PORT',
  },
  gitlab: {
    image: process.env.VIBEM_TEST_GITLAB_IMAGE ?? 'gitlab/gitlab-ce:17.5.2-ce.0',
    port: 80,
    testPort: 3104,
    memory: '4g',
    pids: 4096,
    ready: '/-/readiness',
    heavy: true,
    readySeconds: 900,
    // VM-1220: external_url = the address tests use (nginx stays on 80), so clone URLs and the registry's token realm
    // (`<external_url>/jwt/auth`) are reachable; the container registry on plain http (5050 on the service network in
    // runs; 127.0.0.1:3103 on the host) for the live registry contract (gitlab-registry.contract.test.ts).
    env: (url) => ({
      GITLAB_OMNIBUS_CONFIG: [
        `external_url '${url}'`,
        "nginx['listen_port'] = 80",
        "nginx['listen_https'] = false",
        `registry_external_url '${gitlabRegistryUrl(url)}'`,
        `registry_nginx['listen_port'] = ${GITLAB_REGISTRY_PORT}`,
        "registry_nginx['listen_https'] = false",
        "gitlab_rails['registry_enabled'] = true",
      ].join('; '),
    }),
    args: () => (NETWORK ? [] : ['-p', `127.0.0.1:${GITLAB_REGISTRY_TEST_PORT}:${GITLAB_REGISTRY_PORT}`]),
    // Tokens for the gitlab adapter's live contract suite (VM-831): an admin token with every scope the platform
    // uses, a read_api-only one (missing_scopes) and a group vibem-it as owner. Set with gitlab-rails (documented
    // "create a personal access token programmatically"), so the values are known without parsing output.
    provision: async (ctx) => {
      const token = `glpat-${pw()
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 20)}`;
      const scoped = `glpat-${pw()
        .replace(/[^A-Za-z0-9]/g, '')
        .slice(0, 20)}`;
      const ruby = [
        "u = User.find_by_username('root')",
        `t = u.personal_access_tokens.create(name: 'it', scopes: [:api, :read_user, :read_repository, :write_repository, :read_registry, :write_registry], expires_at: 30.days.from_now); t.set_token('${token}'); t.save!`,
        `r = u.personal_access_tokens.create(name: 'it-read', scopes: [:read_api], expires_at: 30.days.from_now); r.set_token('${scoped}'); r.save!`,
      ].join('; ');
      ctx.exec([], ['gitlab-rails', 'runner', ruby]);
      const res = await fetch(`${ctx.url}/api/v4/groups`, {
        method: 'POST',
        headers: { 'private-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'vibem-it', path: 'vibem-it', visibility: 'private' }),
      });
      if (!res.ok) throw new Error(`creating the test group answered ${res.status}`);
      const group = /** @type {{ id: number }} */ (await res.json());
      // The registry contract's project (VM-1220): pushes and cleans its own repositories there.
      const project = await fetch(`${ctx.url}/api/v4/projects`, {
        method: 'POST',
        headers: { 'private-token': token, 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'vibemachine-images',
          path: 'vibemachine-images',
          namespace_id: group.id,
          visibility: 'private',
          container_registry_access_level: 'enabled',
        }),
      });
      if (!project.ok) throw new Error(`creating the registry test project answered ${project.status}`);
      return {
        TOKEN: token,
        SCOPED_TOKEN: scoped,
        OWNER: 'vibem-it',
        REGISTRY_URL: gitlabRegistryUrl(ctx.url),
        REGISTRY_TOKEN: token,
        REGISTRY_PROJECT: 'vibem-it/vibemachine-images',
      };
    },
    exports:
      'URL, TOKEN (root, all scopes), SCOPED_TOKEN (read_api), OWNER (group vibem-it), REGISTRY_URL (plain http), ' +
      'REGISTRY_TOKEN (api, read_registry, write_registry), REGISTRY_PROJECT (vibem-it/vibemachine-images)',
  },
  harbor: {
    image: `goharbor/* ${HARBOR_VERSION}`,
    port: 8080,
    testPort: 3115,
    // The components' caps together (idle they use ~180 MB); pids = the largest per-container cap.
    memory: '1152m',
    pids: 128,
    ready: '/api/v2.0/ping',
    readySeconds: 120,
    heavy: true,
    multi: harborStack,
    prepare: () => ({ secrets: { ADMIN_PASSWORD: pw() }, dbPassword: pw() }),
    provision: harborProvision,
    exports:
      'URL, PROJECT (vibem), USER + PASSWORD (robot: pull, push, delete, list + artifact/tag listing and delete), ' +
      'SCOPED_USER + SCOPED_PASSWORD (robot: pull), both with project read; ADMIN_PASSWORD',
  },
  plane: {
    unwired: 'multi-container (api, worker, web, postgres, redis, minio); wired with the tracker milestone (M18)',
    heavy: true,
    memory: '3g',
  },
};

// ── docker plumbing ─────────────────────────────────────────────────────────

function docker(args, opts = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
}

/** Runs a one-shot command in a memory-capped throwaway container and returns its stdout. */
export function oneShot(image, cmd) {
  const name = `vibem-test-oneshot-${randomBytes(4).toString('hex')}`;
  docker(['create', '--name', name, '--memory', '64m', '--memory-swap', '64m', '--pids-limit', '32', image, ...cmd]);
  try {
    const out = docker(['start', '-a', name]);
    return out;
  } finally {
    try {
      docker(['rm', '-f', name]);
    } catch {
      /* already gone */
    }
  }
}

export function containerName(svc) {
  return RUN_SUFFIX ? `vibem-test-${svc}-${RUN_SUFFIX}` : `vibem-test-${svc}`;
}
const NETWORK = RUN_SUFFIX ? `vibem-test-svc-${RUN_SUFFIX}` : '';

function removeContainer(name) {
  try {
    docker(['rm', '-f', '-v', name]);
  } catch {
    /* not there */
  }
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

function tcpOpen(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port, timeout: 2000 });
    sock.once('connect', () => {
      sock.destroy();
      resolve(true);
    });
    sock.once('error', () => resolve(false));
    sock.once('timeout', () => {
      sock.destroy();
      resolve(false);
    });
  });
}

async function waitReady(def, host, port, url) {
  const deadline = Date.now() + (def.readySeconds ?? 120) * 1000;
  const ready = typeof def.ready === 'string' ? { path: def.ready, status: [200] } : def.ready;
  while (Date.now() < deadline) {
    if (def.ready === 'tcp') {
      if (await tcpOpen(host, port)) return;
    } else {
      try {
        const res = await fetch(`${url}${ready.path}`, { signal: AbortSignal.timeout(3000) });
        if (ready.status.includes(res.status)) return;
      } catch {
        /* not up yet */
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`did not become ready within ${def.readySeconds ?? 120} s`);
}

/** This (run) container's address on the services network: where a service reaches the test, e.g. for webhooks. */
function callbackHost(serviceNames) {
  if (!NETWORK) return '';
  try {
    const out = docker([
      'network',
      'inspect',
      NETWORK,
      '-f',
      '{{range .Containers}}{{.Name}} {{.IPv4Address}}{{"\\n"}}{{end}}',
    ]);
    for (const line of out.split('\n')) {
      const [name, addr] = line.trim().split(/\s+/);
      if (name && addr && !name.startsWith('vibem-test-') && !serviceNames.includes(name))
        return addr.replace(/\/.*/, '');
    }
  } catch {
    /* no network */
  }
  return '';
}

/** Why a service cannot start here, or null. */
export function refusal(svc, def, { heavy }) {
  if (!def) return `unknown service ${svc} (node scripts/it-services.mjs ls)`;
  if (def.unwired) return `${svc} is not wired yet: ${def.unwired}`;
  if (def.privileged && IN_RUN)
    return `${svc} needs a privileged container, which runs may not start: use a test machine (vibem test-machine create, VM-534)`;
  if (def.heavy && !heavy)
    return (
      `${svc} is heavy (${def.memory}, ${def.pids ?? '?'} pids): it runs on demand from a runbook that reserves it ` +
      `(requires.resources, VM-860), not in the gate; pass --heavy to start it anyway`
    );
  return null;
}

/** `4g` / `512m` → MB. */
export function memoryMb(text) {
  const m = /^(\d+)([mg])$/.exec(String(text ?? ''));
  if (!m) return 0;
  return Number(m[1]) * (m[2] === 'g' ? 1024 : 1);
}

/**
 * What the run's Docker proxy lets its sibling containers use (task VM-860; the node sets both in runs with
 * Docker-in-run): memory of all of them together and the pids cap of each. null outside runs or on older nodes.
 */
export function runBudget(env = process.env) {
  const mem = Number(env.VIBEM_DOCKER_MEM_MB);
  const pids = Number(env.VIBEM_DOCKER_MAX_PIDS);
  if (!(mem > 0) || !(pids > 0)) return null;
  return { memMb: mem, maxPids: pids };
}

/**
 * Why these services do not fit the run's Docker-in-run budget, or null (task VM-860). Too little memory makes the
 * proxy refuse the container; a pids cap below the service's would be lowered silently and the service then aborts
 * (exit 134) when it cannot start a thread, so both are refused up front with what to do.
 */
export function budgetRefusal(svcs, budget) {
  if (!budget) return null;
  const how =
    'heavy suites run on demand from a runbook that reserves them (requires.resources: memory_mb, pids); ' +
    'light ones fit docker_in_run.mem_limit_mb';
  const need = svcs.reduce((n, s) => n + memoryMb(SERVICES[s]?.memory), 0);
  if (need > budget.memMb) {
    return `${svcs.join(' + ')} ${svcs.length === 1 ? 'needs' : 'need'} ${need} MB, more than this run's Docker-in-run budget of ${budget.memMb} MB: ${how}`;
  }
  for (const s of svcs) {
    const pids = SERVICES[s]?.pids ?? 256;
    if (pids > budget.maxPids) {
      return (
        `${s} needs ${pids} pids, above this run's per-container cap of ${budget.maxPids}: it would abort at the ` +
        `pids limit (exit 134); ${how}`
      );
    }
  }
  return null;
}

/**
 * Whether a service ran into its pids limit (task VM-860): the cgroup's `pids.events` while it runs, its exit code
 * after; a line to print, or null. A service that cannot start a thread usually aborts (exit 134, SIGABRT).
 */
export function pidsProblem(svc, { events, exitCode, limit }) {
  const hits = /^max (\d+)$/m.exec(events ?? '');
  if (hits && Number(hits[1]) > 0) {
    return `${svc} hit its pids limit (${limit}) ${hits[1]} time(s): raise its pids in the catalog and the run's reservation`;
  }
  if (exitCode === 134) {
    return `${svc} exited 134 (SIGABRT): most often a thread it could not start at its pids limit (${limit})`;
  }
  return null;
}

/** {@link pidsProblem} of a live or exited container; null when Docker cannot tell. */
function pidsCheck(svc, name) {
  const limit = SERVICES[svc]?.pids ?? 256;
  let events = '';
  let exitCode = null;
  try {
    events = docker(['exec', name, 'cat', '/sys/fs/cgroup/pids.events']);
  } catch {
    /* stopped, or no cat in the image */
  }
  try {
    const state = JSON.parse(docker(['inspect', '--format', '{{json .State}}', name]));
    if (!state.Running) exitCode = state.ExitCode;
  } catch {
    /* gone */
  }
  return pidsProblem(svc, { events, exitCode, limit });
}

const envKey = (svc, key) => `VIBEM_IT_${svc.toUpperCase()}_${key}`;

/** Starts one service and returns its env. */
export async function up(svc, opts = {}) {
  const def = SERVICES[svc];
  const why = refusal(svc, def, opts);
  if (why) throw new Error(why);
  const name = containerName(svc);
  const host = IN_RUN ? name : '127.0.0.1';
  const port = IN_RUN ? def.port : def.testPort;
  const url = `http://${host}:${port}`;
  removeContainer(name);
  if (!IN_RUN && !(await portFree(def.testPort)))
    throw new Error(`port ${def.testPort} is busy; free it or stop the service using it`);
  if (NETWORK) {
    try {
      docker(['network', 'inspect', NETWORK]);
    } catch {
      docker(['network', 'create', '--label', `${LABEL}=network`, NETWORK]);
    }
  }
  const prep = def.prepare ? def.prepare() : {};
  if (def.multi) return upMulti(svc, def, { name, host, port, url, prep });
  const env = def.env ? def.env(url, def.port, prep) : {};
  const args = [
    'create',
    '--name',
    name,
    '--label',
    `${LABEL}=${svc}`,
    '--memory',
    def.memory,
    '--memory-swap',
    def.memory,
    '--pids-limit',
    String(def.pids ?? 256),
    ...(def.privileged ? ['--privileged'] : []),
    ...(NETWORK ? ['--network', NETWORK] : ['-p', `127.0.0.1:${def.testPort}:${def.port}`]),
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    ...(def.args ? def.args(prep) : []),
    def.image,
    ...(def.cmd ? def.cmd(prep, def.port) : []),
  ];
  docker(args);
  docker(['start', name]);
  try {
    await waitReady(def, host, port, url);
    const ctx = {
      name,
      host,
      port,
      url,
      exec: (dockerArgs, cmd) => docker(['exec', ...dockerArgs, name, ...cmd]),
      callbackHost: () => callbackHost([name]),
    };
    const extra = def.provision ? await def.provision(ctx, prep) : {};
    const out = { [envKey(svc, 'HOST')]: host, [envKey(svc, 'PORT')]: String(port) };
    if (def.ready !== 'tcp') out[envKey(svc, 'URL')] = url;
    for (const [k, v] of Object.entries(extra)) out[envKey(svc, k)] = String(v ?? '');
    return out;
  } catch (err) {
    let logs = '';
    try {
      logs = docker(['logs', '--tail', '30', name], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      /* none */
    }
    const pids = pidsCheck(svc, name);
    removeContainer(name);
    throw new Error(
      `${svc}: ${err instanceof Error ? err.message : String(err)}${pids ? `\n${pids}` : ''}${logs ? `\n${logs}` : ''}`,
      { cause: err },
    );
  }
}

/** A service of several containers (Harbor, VM-1177): its stack starts them; ready and provision as for one. */
async function upMulti(svc, def, { name, host, port, url, prep }) {
  try {
    await def.multi.start({ host, port, prep });
    await waitReady(def, host, port, url);
    const ctx = {
      name,
      host,
      port,
      url,
      exec: (a, cmd) => docker(['exec', ...a, name, ...cmd]),
      callbackHost: () => '',
    };
    const extra = def.provision ? await def.provision(ctx, prep) : {};
    const out = { [envKey(svc, 'HOST')]: host, [envKey(svc, 'PORT')]: String(port), [envKey(svc, 'URL')]: url };
    for (const [k, v] of Object.entries(extra)) out[envKey(svc, k)] = String(v ?? '');
    return out;
  } catch (err) {
    const logs = def.multi.logs();
    def.multi.stop();
    throw new Error(`${svc}: ${err instanceof Error ? err.message : String(err)}${logs ? `\n${logs}` : ''}`, {
      cause: err,
    });
  }
}

/**
 * Removes services (all of this run's / host's when `svcs` is empty) and the run's network once none of this run's
 * service containers is left; returns what it removed. Runs: the Docker proxy refuses `ps --filter network=` ("invalid
 * filter") and attaches the run container to the networks it creates, so "left" = this run's labelled containers
 * (VM-1085: a failed `up` and `down --all` used to leave the network behind). `exec`/`network`/`suffix` for tests.
 */
export function down(svcs, { exec = docker, network = NETWORK, suffix = RUN_SUFFIX, services = SERVICES } = {}) {
  // Several containers, volumes and a network of their own (Harbor): their stack removes them.
  for (const [svc, def] of Object.entries(services))
    if (def.multi && (!svcs.length || svcs.includes(svc))) def.multi.stop();
  const ours = () =>
    exec(['ps', '-a', '--filter', `label=${LABEL}`, '--format', '{{.Names}}'])
      .split('\n')
      .map((s) => s.trim())
      .filter((n) => n && (suffix ? n.endsWith(`-${suffix}`) : !/-[0-9a-z]{8}$/.test(n)));
  const names = svcs.length
    ? svcs.map((svc) => (suffix ? `vibem-test-${svc}-${suffix}` : `vibem-test-${svc}`))
    : ours();
  for (const n of names) {
    try {
      exec(['rm', '-f', '-v', n]);
    } catch {
      /* not there */
    }
  }
  const removed = [...names];
  if (network) {
    try {
      exec(['network', 'inspect', network]);
    } catch {
      return removed; // no network (never created, or already removed)
    }
    try {
      if (!ours().length) {
        exec(['network', 'rm', network]);
        removed.push(`network ${network}`);
      }
    } catch (err) {
      console.error(`could not remove ${network}: ${err instanceof Error ? err.message.trim() : String(err)}`);
    }
  }
  return removed;
}

const shellQuote = (v) => `'${String(v).replace(/'/g, `'\\''`)}'`;

function list() {
  const rows = Object.entries(SERVICES).map(([svc, d]) => {
    const flags = [
      d.heavy ? 'heavy' : '',
      d.privileged ? 'privileged (test machine in runs)' : '',
      d.unwired ? 'not wired' : '',
    ]
      .filter(Boolean)
      .join(', ');
    return `${svc.padEnd(10)} ${(d.image ?? '-').padEnd(52)} ${(d.memory ?? '').padEnd(5)} ${flags || 'light'}\n${' '.repeat(11)}env: ${d.exports ?? d.unwired}`;
  });
  console.log(rows.join('\n'));
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const sep = rest.indexOf('--');
  const own = sep >= 0 ? rest.slice(0, sep) : rest;
  const command = sep >= 0 ? rest.slice(sep + 1) : [];
  const heavy = own.includes('--heavy');
  const all = own.includes('--all');
  const envFileAt = own.indexOf('--env-file');
  const envFile = envFileAt >= 0 ? own[envFileAt + 1] : null;
  const svcs = own.filter((a, i) => !a.startsWith('--') && !(envFileAt >= 0 && i === envFileAt + 1));
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'ignore' });
  } catch {
    if (cmd !== 'ls') {
      console.error('no docker (inside a run: vibem tool add docker-client; Docker-in-run must be on)');
      return 2;
    }
  }
  if (cmd === 'ls') {
    list();
    return 0;
  }
  if (cmd === 'down') {
    if (!svcs.length && !all) {
      console.error('down <svc...> | --all');
      return 2;
    }
    console.error(`removed: ${down(all ? [] : svcs).join(', ') || 'nothing'}`);
    return 0;
  }
  if (cmd !== 'up' && cmd !== 'run') {
    console.error(
      'usage: it-services.mjs ls | up <svc...> [--env-file F] [--heavy] | down <svc...>|--all | run <svc...> -- <cmd...>',
    );
    return 2;
  }
  if (!svcs.length) {
    console.error(`${cmd}: name at least one service`);
    return 2;
  }
  for (const s of svcs) {
    const why = refusal(s, SERVICES[s], { heavy });
    if (why) {
      console.error(why);
      return 3;
    }
  }
  const over = IN_RUN ? budgetRefusal(svcs, runBudget()) : null;
  if (over) {
    console.error(over);
    return 3;
  }
  if (cmd === 'run' && !command.length) {
    console.error('run <svc...> -- <command...>');
    return 2;
  }
  const env = {};
  const started = [];
  const cleanup = () => {
    if (cmd === 'run') down(started);
  };
  process.once('SIGINT', () => {
    cleanup();
    process.exit(130);
  });
  process.once('SIGTERM', () => {
    cleanup();
    process.exit(143);
  });
  try {
    for (const s of svcs) {
      console.error(`starting ${s} (${SERVICES[s].image}, ${SERVICES[s].memory}) …`);
      started.push(s);
      Object.assign(env, await up(s, { heavy }));
      console.error(`${s} ready`);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    down(started);
    return 1;
  }
  if (cmd === 'up') {
    const lines = Object.entries(env).map(([k, v]) => `export ${k}=${shellQuote(v)}`);
    if (envFile) {
      writeFileSync(envFile, `${lines.join('\n')}\n`, { mode: 0o600 });
      console.error(`env written to ${envFile}`);
    } else console.log(lines.join('\n'));
    return 0;
  }
  try {
    const r = spawnSync(command[0], command.slice(1), { stdio: 'inherit', env: { ...process.env, ...env } });
    // A failed suite: say whether a service ran into its pids limit before the services go (task VM-860).
    if (r.status !== 0) {
      for (const s of started) {
        const p = pidsCheck(s, containerName(s));
        if (p) console.error(p);
      }
    }
    return r.status ?? 1;
  } finally {
    cleanup();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err);
      process.exit(1);
    },
  );
}
