#!/usr/bin/env node
// Self-hosted services for integration tests (SPEC §17.44.9 item 2, task VM-822): starts throwaway containers of the
// services integrations talk to, waits until they answer, provisions a test identity and hands the test its address
// and credentials as env vars.
//
//   node scripts/it-services.mjs ls                              the catalog (memory, heavy, privileged, notes)
//   node scripts/it-services.mjs up <svc...> [--env-file F]      start, wait, provision; prints `export VAR=…` lines
//   node scripts/it-services.mjs down <svc...> | --all           remove them (and the run's network once empty)
//   node scripts/it-services.mjs run <svc...> -- <command...>    up, run the command with the env, always down
//   options: --heavy (allow services marked heavy: GitLab CE, Harbor — nightly on a node that fits them)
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
export const IN_RUN = Boolean(process.env.VIBEM_RUN_ID) && process.env.DOCKER_HOST === 'unix:///var/run/docker.sock';
const LABEL = 'it-service.vibemachine'; // the run's Docker proxy reserves the vibem.* labels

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
    return { TOKEN: token, OWNER: 'vibem-it', USER_TOKEN: userToken, CALLBACK_HOST: ctx.callbackHost() };
  };
  return { env, provision };
}

const gitea = giteaLike('gitea', 'GITEA');
const forgejo = giteaLike('forgejo', 'FORGEJO');

/**
 * The catalog. `port` = the service's own port, `testPort` = its port on the host (3101–3119), `ready` = an HTTP path
 * that answers when it is up (`tcp` = a TCP connect suffices), `provision` = test identity → extra env.
 * `privileged` services cannot start in runs (the run's Docker proxy refuses them): use a test machine
 * (`vibem test-machine create`, task VM-534). `heavy` ones need --heavy (nightly on a node that fits them, VM-860).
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
    exports: 'URL, TOKEN (admin), OWNER (org vibem-it), USER_TOKEN (regular user), CALLBACK_HOST',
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
    exports: 'URL, TOKEN, OWNER, USER_TOKEN, CALLBACK_HOST (as gitea)',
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
    cmd: (_p, port) => ['serve', '--listen-http', `:${port}`],
    exports: 'URL',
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
    exports: 'URL (root password: docker exec … cat /etc/gitlab/initial_root_password)',
  },
  harbor: {
    unwired:
      'multi-container (installer + compose); runs nightly on a node that fits it once VM-860 places heavy tests',
    heavy: true,
    memory: '4g',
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
    return `${svc} is heavy (${def.memory}): it runs nightly on a node that fits it; pass --heavy to start it anyway`;
  return null;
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
    removeContainer(name);
    throw new Error(`${svc}: ${err instanceof Error ? err.message : String(err)}${logs ? `\n${logs}` : ''}`, {
      cause: err,
    });
  }
}

/** Removes services (all of this run's / host's when `svcs` is empty) and the run's network once nothing is left. */
export function down(svcs) {
  const names = svcs.length
    ? svcs.map(containerName)
    : docker(['ps', '-a', '--filter', `label=${LABEL}`, '--format', '{{.Names}}'])
        .split('\n')
        .map((s) => s.trim())
        .filter((n) => n && (RUN_SUFFIX ? n.endsWith(`-${RUN_SUFFIX}`) : !/-[0-9a-z]{8}$/.test(n)));
  for (const n of names) removeContainer(n);
  if (NETWORK) {
    try {
      const left = docker([
        'ps',
        '-a',
        '--filter',
        `network=${NETWORK}`,
        '--filter',
        `label=${LABEL}`,
        '--format',
        '{{.Names}}',
      ]).trim();
      if (!left) docker(['network', 'rm', NETWORK]);
    } catch {
      /* gone, or the run container still attached: run end removes it */
    }
  }
  return names;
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
