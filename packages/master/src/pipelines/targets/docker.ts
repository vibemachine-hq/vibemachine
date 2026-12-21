/**
 * The `docker` pipeline target (SPEC §17.45.2, task VM-849): a step's command against a **remote Docker engine**, run
 * like a node step (a run-image container on a node with a fresh checkout of the project's repos, so `docker compose
 * -f deploy/compose.yml up -d` finds its file) with the project's tools mounted (the docker CLI and compose from the
 * `docker-client` tool; `script.run.tools`, protocol 40) and `DOCKER_HOST` pointing at the engine. The node's own
 * Docker is never reachable from it.
 *
 * - **TLS** (`url: tcp://host:2376`): `ca_secret`, `cert_secret` and `key_secret` are written to a private temp dir in
 *   the container (`DOCKER_CERT_PATH`, `DOCKER_TLS_VERIFY=1`); plain tcp without TLS is refused.
 * - **SSH** (`url: ssh://user@host[:port]`): `key_secret` (a PKCS#8 Ed25519 key is converted to OpenSSH's format) and
 *   one known_hosts line with the **pinned** host key, as the ssh target pins it (`host-keys.ts`: a pin recorded with
 *   its public key needs no key exchange; else one scan from the master, a changed key fails the step before the
 *   container starts; the first use pins it on the pipeline). An `ssh` wrapper
 *   first on PATH makes the docker CLI use only that key and that host key (`StrictHostKeyChecking=yes`).
 * - **Rollback by the previous tag**: the wrapper lists the engine's running containers (`name=image`) before and
 *   after the command. Containers whose image changed or that went away are output as `replaced_images` (`name=image
 *   …`) and `previous_image_<name>`, and every later docker step of the same run (rollback steps too, also after a
 *   failed step, whose outputs the executor drops) gets `VIBEM_PREVIOUS_IMAGE_<NAME>` and `VIBEM_REPLACED_IMAGES`:
 *   the first image each container had in this run, so a rollback step redeploys it.
 * - **Docker-host integration** (VM-1157): `integration` names a `docker` integration (kind `deploy`) instead of the
 *   inline settings: `settings.docker_host` (`tcp://…` or `ssh://user@host`, as the step's `url`; an integration's
 *   `url` is http(s) only), `auth.secret` (the SSH key for ssh://, the client key for tcp://) and `auth.extra.ca` and
 *   `auth.extra.cert` (tcp://). Host key pins stay on the step (first use writes them there, as for an inline url).
 * The credentials travel as session env (node-delivered like secrets) and are unset before the command runs.
 */
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSshPrivateKey } from '@vibem/node';
import type { PipelineCheck, PipelineStep } from '@vibem/shared';
import { hostPattern, type KeyScan } from '../../git/ssh.js';
import type {
  DryRunSecret,
  PipelineStepContext,
  PipelineStepResult,
  PipelineTargetPipeline,
  PipelineTargetRunner,
} from '../targets.js';
import type { NodeTarget } from './node.js';
import { outputMarker, parseOutputsText, RECORD_ENV, RECORD_FN, recordingLog, shellQuote } from './shell.js';
import {
  CLOSED_BEFORE_LOGIN,
  HostKeys,
  HostKeyUnchecked,
  hostPublicKeyProblem,
  type SshHostKeyPins,
} from './host-keys.js';
import { SSH_LOGIN_REFUSED, SSH_UNREACHABLE, sshConnectArgs, sshOnce } from './ssh.js';
import type { StepIntegration } from './portainer.js';

export interface DockerTargetOptions {
  /** The `ssh` binary of the dry-run's login to an ssh:// engine (VM-2192; default from PATH). */
  sshBin?: string;
  /**
   * `GET /version` of a tcp:// engine with the client certificate (VM-2192, the dry-run's login); default
   * {@link dockerTlsVersion}, a fake in tests.
   */
  tlsVersion?: typeof dockerTlsVersion;
  /** The node transport (the node target's `script.run`). */
  node: Pick<NodeTarget, 'runOnNode'>;
  pins: SshHostKeyPins;
  keyscan?: KeyScan;
  /** Shared with the ssh target (one scan cache per master); default: its own from `pins` and `keyscan`. */
  hostKeys?: HostKeys;
  /** Docker-host integrations (VM-1157): by id or name, undefined when missing or not allowed for the project. */
  integration?(ref: string, projectId: string | null): StepIntegration | undefined;
}

/** Where a step's engine is and the vault names of its credentials (inline or from its integration). */
export interface DockerConnection {
  url: string;
  ca: string | null;
  cert: string | null;
  key: string | null;
  /** `integration <name>` or `url`: where problems point. */
  from: string;
}

type DockerSettings = NonNullable<PipelineStep['target']['docker']>;

/** Env names the credentials reach the container under (unset before the command runs). */
const ENV = {
  ca: 'VIBEM_DOCKER_TLS_CA',
  cert: 'VIBEM_DOCKER_TLS_CERT',
  key: 'VIBEM_DOCKER_TLS_KEY',
  sshKey: 'VIBEM_DOCKER_SSH_KEY',
  knownHosts: 'VIBEM_DOCKER_KNOWN_HOSTS',
} as const;

export interface DockerEndpoint {
  kind: 'tls' | 'ssh';
  host: string;
  port: number;
  user: string | null;
  /** `DOCKER_HOST` as the CLI gets it. */
  dockerHost: string;
}

/** `tcp://host:port` or `ssh://[user@]host[:port]`, or why not. */
export function dockerEndpoint(url: string): DockerEndpoint {
  const m = /^(tcp|ssh):\/\/(?:([A-Za-z0-9._-]+)@)?(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+)(?::(\d{1,5}))?\/?$/.exec(url);
  if (!m) throw new Error('url: expected tcp://host:2376 or ssh://user@host[:port]');
  const [, scheme, user, rawHost, rawPort] = m;
  const host = rawHost!.replace(/^\[|\]$/g, '');
  if (host.startsWith('-')) throw new Error('url: the host must not start with -');
  if (scheme === 'tcp') {
    if (user) throw new Error('url: tcp:// takes no user');
    const port = Number(rawPort ?? 2376);
    return { kind: 'tls', host, port, user: null, dockerHost: `tcp://${rawHost}:${port}` };
  }
  const port = Number(rawPort ?? 22);
  if (!user) throw new Error('url: ssh:// needs a user (ssh://deploy@host)');
  return { kind: 'ssh', host, port, user, dockerHost: `ssh://${user}@${rawHost}${rawPort ? `:${port}` : ''}` };
}

/** A Docker-host integration's engine (`settings.docker_host`, VM-1157), or null. */
export function dockerHostOf(settings: Record<string, unknown> | undefined): string | null {
  const v = settings?.docker_host;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** Env name part of a container name: `web-1` → `WEB_1`. */
export const containerEnvName = (name: string) =>
  name
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '_')
    .slice(0, 40);

/** Shell text before the command: credentials to files, `DOCKER_HOST`, the images before. */
export function dockerPrelude(endpoint: DockerEndpoint): string {
  // A private dir that allows executables (the ssh wrapper): /tmp is often mounted noexec, so HOME and the workspace
  // come first.
  const lines = [
    "vibem_dd=''",
    'for vibem_base in "$HOME" "$PWD" "${TMPDIR:-/tmp}"; do',
    '  vibem_t="$(mktemp -d "$vibem_base/.vibem-docker.XXXXXX" 2>/dev/null)" || continue',
    `  printf '#!/bin/sh\\nexit 0\\n' > "$vibem_t/x" && chmod 700 "$vibem_t" "$vibem_t/x"`,
    '  if "$vibem_t/x" 2>/dev/null; then vibem_dd="$vibem_t"; rm -f "$vibem_t/x"; break; fi',
    '  rm -rf "$vibem_t"',
    'done',
    '[ -n "$vibem_dd" ] || { echo "vibem: no writable directory that allows executables (HOME, the workspace, TMPDIR)" >&2; exit 1; }',
    'trap \'rm -rf "$vibem_dd"\' EXIT',
  ];
  if (endpoint.kind === 'tls') {
    lines.push(
      `printf '%s\\n' "$${ENV.ca}" > "$vibem_dd/ca.pem"`,
      `printf '%s\\n' "$${ENV.cert}" > "$vibem_dd/cert.pem"`,
      `(umask 077; printf '%s\\n' "$${ENV.key}" > "$vibem_dd/key.pem")`,
      `export DOCKER_TLS_VERIFY=1 DOCKER_CERT_PATH="$vibem_dd"`,
    );
  } else {
    lines.push(
      'vibem_ssh="$(command -v ssh)" || { echo "vibem: no ssh client in the step container" >&2; exit 1; }',
      `(umask 077; printf '%s\\n' "$${ENV.sshKey}" > "$vibem_dd/id")`,
      `printf '%s\\n' "$${ENV.knownHosts}" > "$vibem_dd/known_hosts"`,
      'mkdir "$vibem_dd/bin"',
      // The docker CLI runs `ssh` from PATH: this one trusts only the pinned key and logs in only with the step's key.
      `printf '#!/bin/sh\\nexec "%s" -F /dev/null -i "%s" -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes ` +
        `-o StrictHostKeyChecking=yes -o UserKnownHostsFile="%s" -o GlobalKnownHostsFile=/dev/null "$@"\\n' ` +
        `"$vibem_ssh" "$vibem_dd/id" "$vibem_dd/known_hosts" > "$vibem_dd/bin/ssh"`,
      'chmod 755 "$vibem_dd/bin/ssh"',
      'PATH="$vibem_dd/bin:$PATH"; export PATH',
    );
  }
  lines.push(
    `unset ${Object.values(ENV).join(' ')}`,
    `DOCKER_HOST=${shellQuote(endpoint.dockerHost)}; export DOCKER_HOST`,
    'command -v docker >/dev/null || { echo "vibem: no docker CLI in the step container: add the docker-client tool to the project (vibem tool add docker-client)" >&2; exit 127; }',
    `vibem_images() { docker ps --format '{{.Names}}={{.Image}}' 2>/dev/null; }`,
    'vibem_before="$(vibem_images)"',
    // The images before the command, on the log stream: a step the node kills at its timeout never runs the
    // epilogue, and the rollback still needs them (VM-1286).
    RECORD_FN,
    `vibem_record "images_before=$(printf '%s ' $vibem_before)"`,
  );
  return lines.join('\n');
}

/** Shell text after the command: the containers whose image changed or that went away, as outputs. */
export const DOCKER_EPILOGUE = [
  'vibem_after="$(vibem_images)"',
  "vibem_replaced=''",
  'for vibem_l in $vibem_before; do',
  '  vibem_n="${vibem_l%%=*}"; vibem_i="${vibem_l#*=}"',
  `  vibem_a="$(printf '%s\\n' "$vibem_after" | awk -F= -v n="$vibem_n" '$1 == n { print substr($0, length(n) + 2); exit }')"`,
  '  if [ "$vibem_a" != "$vibem_i" ]; then',
  '    vibem_replaced="$vibem_replaced $vibem_n=$vibem_i"',
  `    vibem_k="$(printf '%s' "$vibem_n" | tr -c 'A-Za-z0-9_' '_' | cut -c1-40)"`,
  '    echo "previous_image_$vibem_k=$vibem_i" >> "$VIBEM_OUTPUT"',
  '  fi',
  'done',
  'echo "replaced_images=${vibem_replaced# }" >> "$VIBEM_OUTPUT"',
].join('\n');

function settings(step: PipelineStep): DockerSettings {
  const t = step.target.docker;
  if (!t) throw new Error(`step ${step.name} is not a docker step`);
  return t;
}

export class DockerTarget implements PipelineTargetRunner {
  /** Run → container name → the first image it had in this run (before any docker step replaced it). */
  private readonly previous = new Map<string, Map<string, string>>();
  private readonly hostKeys: HostKeys;

  constructor(private readonly opts: DockerTargetOptions) {
    this.hostKeys =
      opts.hostKeys ?? new HostKeys({ pins: opts.pins, ...(opts.keyscan ? { keyscan: opts.keyscan } : {}) });
  }

  /** The step's connection (its integration's, else its own settings), or the problems that stop it. */
  connection(t: DockerSettings, projectId: string | null): { conn: DockerConnection | null; problems: string[] } {
    if (!t.integration) {
      if (!t.url) return { conn: null, problems: [] };
      return {
        conn: {
          url: t.url,
          ca: t.ca_secret ?? null,
          cert: t.cert_secret ?? null,
          key: t.key_secret ?? null,
          from: 'url',
        },
        problems: [],
      };
    }
    const name = t.integration;
    const problems: string[] = [];
    if (t.url || t.ca_secret || t.cert_secret || t.key_secret) {
      problems.push('integration: give either an integration or url and secrets, not both');
    }
    if (!this.opts.integration) return { conn: null, problems: [...problems, 'integration: not available here'] };
    const row = this.opts.integration(name, projectId);
    // Missing or not allowed: the pipeline service names it at save; a run says it here.
    if (!row) return { conn: null, problems: [...problems, `integration ${name} not found (or not allowed here)`] };
    if (row.provider !== 'docker') problems.push(`integration: ${name} is a ${row.provider} integration, not docker`);
    if (!row.enabled) problems.push(`integration: ${name} is disabled`);
    const host = dockerHostOf(row.settings);
    if (!host) {
      problems.push(`integration: ${name} has no settings.docker_host (tcp://host:2376 or ssh://user@host)`);
    }
    if (!row.secret) problems.push(`integration: ${name} has no key (auth.secret)`);
    if (problems.length) return { conn: null, problems };
    return {
      conn: {
        url: host!,
        ca: row.extra.ca ?? null,
        cert: row.extra.cert ?? null,
        key: row.secret,
        from: `integration ${name}`,
      },
      problems,
    };
  }

  validate(step: PipelineStep, pipeline: PipelineTargetPipeline): string[] {
    const t = settings(step);
    const out: string[] = [];
    if (pipeline.project_id === null) out.push('a docker step needs a project to check out (it runs on a node)');
    const { conn, problems } = this.connection(t, pipeline.project_id);
    out.push(...problems.filter((p) => !p.endsWith('not found (or not allowed here)')));
    if (!conn) return out;
    const via = conn.from === 'url' ? '' : ` (${conn.from})`;
    let endpoint: DockerEndpoint;
    try {
      endpoint = dockerEndpoint(conn.url);
    } catch (err) {
      return [...out, `${(err as Error).message}${via}`];
    }
    if (endpoint.kind === 'tls') {
      if (conn.from === 'url') {
        for (const f of ['ca_secret', 'cert_secret', 'key_secret'] as const) {
          if (!t[f]) out.push(`${f}: tcp:// needs TLS (ca_secret, cert_secret and key_secret); plain tcp is refused`);
        }
      } else if (!conn.ca || !conn.cert) {
        out.push(
          `${conn.from}: tcp:// needs TLS: the CA and client certificate as auth.extra.ca and auth.extra.cert, the ` +
            'client key as auth.secret; plain tcp is refused',
        );
      }
      if (t.host_key || t.host_public_key) out.push('host_key: only for ssh://');
    } else {
      if (!conn.key) out.push('key_secret: ssh:// needs a key (keys only from secrets)');
      if (conn.from === 'url' && (t.ca_secret || t.cert_secret)) out.push('ca_secret, cert_secret: only for tcp://');
      const keyProblem = hostPublicKeyProblem(t.host_key, t.host_public_key);
      if (keyProblem) out.push(keyProblem);
    }
    return out;
  }

  async dryRun(
    step: PipelineStep,
    pipeline: PipelineTargetPipeline,
    signal?: AbortSignal,
    secret?: DryRunSecret,
  ): Promise<PipelineCheck[]> {
    const t = settings(step);
    const { conn } = this.connection(t, pipeline.project_id);
    if (!conn) return [];
    let endpoint: DockerEndpoint;
    try {
      endpoint = dockerEndpoint(conn.url);
    } catch (err) {
      return [{ check: 'docker url', status: 'error', detail: (err as Error).message }];
    }
    if (endpoint.kind === 'tls') {
      const base: PipelineCheck = {
        check: 'docker',
        status: 'ok',
        detail: `${endpoint.dockerHost} over TLS (client certificate)`,
      };
      if (!secret || !conn.ca || !conn.cert || !conn.key) return [base];
      return [await this.tlsLogin(endpoint, conn, secret, signal)];
    }
    let chosen: { key: string; fingerprint: string; fresh?: boolean };
    let hostCheck: PipelineCheck;
    try {
      chosen = await this.hostKeys.resolve({
        pipelineId: pipeline.id || null,
        host: endpoint.host,
        port: endpoint.port,
        hostKey: t.host_key,
        hostPublicKey: t.host_public_key,
        verify: true,
        ...(signal ? { signal } : {}),
      });
      hostCheck =
        chosen.fresh && pipeline.id
          ? { check: 'host key', status: 'ok', detail: `pinned ${chosen.fingerprint} of ${endpoint.host} (first use)` }
          : { check: 'host key', status: 'ok', detail: `${endpoint.host} offers the pinned ${chosen.fingerprint}` };
    } catch (err) {
      const status = err instanceof HostKeyUnchecked ? 'warn' : 'error';
      return [{ check: 'host key', status, detail: err instanceof Error ? err.message : String(err) }];
    }
    if (!secret || !conn.key) return [hostCheck];
    return [hostCheck, await this.sshLogin(endpoint, conn, chosen.key, secret, signal)];
  }

  /**
   * The dry-run's login to an ssh:// engine (VM-2192): from the master, as the step's user with its key, `docker version`
   * (what the docker CLI's ssh transport needs on the host). The step itself connects from a node: a host the master
   * cannot reach is a warning, a refused login or a missing docker on the host an error.
   */
  private async sshLogin(
    endpoint: DockerEndpoint,
    conn: DockerConnection,
    hostKey: string,
    secret: DryRunSecret,
    signal?: AbortSignal,
  ): Promise<PipelineCheck> {
    const who = `${endpoint.user}@${endpoint.host}`;
    let value: string | null;
    try {
      value = secret(conn.key!);
    } catch (err) {
      return { check: 'login', status: 'error', detail: err instanceof Error ? err.message : String(err) };
    }
    if (value === null) {
      return {
        check: 'login',
        status: 'warn',
        detail: `not checked: ${conn.key} is an external ref, read only by a run`,
      };
    }
    const dir = mkdtempSync(join(tmpdir(), 'vibem-pipeline-docker-'));
    chmodSync(dir, 0o700);
    try {
      const { args, env } = sshConnectArgs(
        dir,
        { host: endpoint.host, key_secret: conn.key! },
        endpoint.port,
        hostKey,
        () => value,
      );
      args.push('--', who, "docker version --format '{{.Server.Version}}'");
      const res = await sshOnce(this.opts.sshBin ?? 'ssh', args, env, 30_000, signal);
      const why = res.stderr.trim().split('\n').filter(Boolean).at(-1) ?? `exit code ${res.code ?? 'none'}`;
      if (res.code === 0) {
        const version = res.stdout.trim().split('\n')[0] ?? '';
        return { check: 'login', status: 'ok', detail: `logged in as ${who}; Docker engine ${version || 'answers'}` };
      }
      if (
        /docker daemon socket|docker\.sock|cannot connect to the docker daemon|is the docker daemon running/i.test(
          res.stderr,
        )
      ) {
        return {
          check: 'login',
          status: 'error',
          detail: `logged in as ${who}, but docker could not reach its engine: ${why}. Fix: let ${endpoint.user} use Docker on the host (the docker group) and check that the engine runs`,
        };
      }
      if (res.code === 127 || /docker: (?:command )?not found/i.test(res.stderr)) {
        return {
          check: 'login',
          status: 'error',
          detail: `logged in as ${who}, but the host has no docker CLI on the user's PATH (the docker CLI's ssh transport needs it). Fix: install Docker on the host`,
        };
      }
      if (SSH_LOGIN_REFUSED.test(res.stderr)) {
        return {
          check: 'login',
          status: 'error',
          detail: `${endpoint.host} refused the login of ${endpoint.user} with key ${conn.key}: ${why}. Fix: add the key's public part to ~${endpoint.user}/.ssh/authorized_keys on the host, or check the user in the url`,
        };
      }
      if (SSH_UNREACHABLE.test(res.stderr) || CLOSED_BEFORE_LOGIN.test(res.stderr)) {
        return {
          check: 'login',
          status: 'warn',
          detail: `not checked: the master cannot reach ${endpoint.host} (${why}); the step connects from a node`,
        };
      }
      return { check: 'login', status: 'error', detail: `docker version on ${who} failed: ${why}` };
    } catch (err) {
      return { check: 'login', status: 'error', detail: err instanceof Error ? err.message : String(err) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** The dry-run's login to a tcp:// engine (VM-2192): `GET /version` with the client certificate, from the master. */
  private async tlsLogin(
    endpoint: DockerEndpoint,
    conn: DockerConnection,
    secret: DryRunSecret,
    signal?: AbortSignal,
  ): Promise<PipelineCheck> {
    let creds: { ca: string; cert: string; key: string };
    try {
      const [ca, cert, key] = [secret(conn.ca!), secret(conn.cert!), secret(conn.key!)];
      if (ca === null || cert === null || key === null) {
        return {
          check: 'login',
          status: 'warn',
          detail: 'not checked: a TLS credential is an external ref, read only by a run',
        };
      }
      creds = { ca, cert, key };
    } catch (err) {
      return { check: 'login', status: 'error', detail: err instanceof Error ? err.message : String(err) };
    }
    const res = await (this.opts.tlsVersion ?? dockerTlsVersion)(endpoint.host, endpoint.port, creds, signal);
    if ('version' in res) {
      return {
        check: 'login',
        status: 'ok',
        detail: `${endpoint.dockerHost} accepts the client certificate; Docker engine ${res.version}`,
      };
    }
    if (res.kind === 'unreachable') {
      return {
        check: 'login',
        status: 'warn',
        detail: `not checked: the master cannot reach ${endpoint.dockerHost} (${res.message}); the step connects from a node`,
      };
    }
    return {
      check: 'login',
      status: 'error',
      detail: `${endpoint.dockerHost} refused the TLS login: ${res.message}. Fix: check ca_secret, cert_secret and key_secret (the client certificate must be signed by the CA the engine trusts, the engine's by the CA given)`,
    };
  }

  async run(ctx: PipelineStepContext): Promise<PipelineStepResult> {
    const t = settings(ctx.step);
    const problems = this.validate(ctx.step, { id: ctx.run.pipeline_id, project_id: ctx.run.project_id, name: '' });
    const { conn, problems: missing } = this.connection(t, ctx.run.project_id);
    if (!conn && !problems.length) problems.push(...(missing.length ? missing : ['url or integration is required']));
    if (problems.length) throw new Error(`docker: ${problems.join('; ')}`);
    const endpoint = dockerEndpoint(conn!.url);
    const env: Record<string, string> = {};
    if (endpoint.kind === 'tls') {
      env[ENV.ca] = ctx.secret(conn!.ca!).trim();
      env[ENV.cert] = ctx.secret(conn!.cert!).trim();
      env[ENV.key] = ctx.secret(conn!.key!).trim();
    } else {
      const chosen = await this.hostKeys.resolve({
        runId: ctx.run.id,
        pipelineId: ctx.run.pipeline_id,
        host: endpoint.host,
        port: endpoint.port,
        hostKey: t.host_key,
        hostPublicKey: t.host_public_key,
        signal: ctx.signal,
        log: ctx.log,
      });
      if (ctx.signal.aborted) throw new Error('aborted');
      if (chosen.fresh) ctx.log(`vibem: pinned the host key of ${endpoint.host} on first use: ${chosen.fingerprint}\n`);
      env[ENV.sshKey] = openSshPrivateKey(ctx.secret(conn!.key!).trim());
      env[ENV.knownHosts] = `${hostPattern(endpoint)} ${chosen.key}`;
    }
    // What earlier docker steps of this run replaced: the rollback's images.
    const previous = this.previous.get(ctx.run.id) ?? new Map<string, string>();
    for (const [name, image] of previous) env[`VIBEM_PREVIOUS_IMAGE_${containerEnvName(name)}`] = image;
    if (previous.size) {
      env.VIBEM_REPLACED_IMAGES = [...previous].map(([n, i]) => `${n}=${i}`).join(' ');
    }
    ctx.log(`vibem: docker engine ${endpoint.dockerHost}${conn!.from === 'url' ? '' : ` (${conn!.from})`}\n`);
    env[RECORD_ENV] = outputMarker();
    const log = recordingLog((chunk) => ctx.log(chunk), env[RECORD_ENV]);
    // Recorded whatever the exit: a failed deploy is when the rollback needs them.
    const record = (replaced: string) => {
      for (const pair of replaced.split(' ').filter(Boolean)) {
        const eq = pair.indexOf('=');
        const name = pair.slice(0, eq);
        if (eq > 0 && !previous.has(name)) previous.set(name, pair.slice(eq + 1));
      }
      if (previous.size) this.previous.set(ctx.run.id, previous);
    };
    let res: PipelineStepResult;
    try {
      res = await this.opts.node.runOnNode(
        { ...ctx, log: (chunk) => log.write(chunk) },
        {},
        { prelude: dockerPrelude(endpoint), epilogue: DOCKER_EPILOGUE, env, tools: true, what: 'docker' },
      );
    } catch (err) {
      // Killed before the epilogue compared the containers (VM-1286): every container the step saw before keeps the
      // image it had, so a rollback can put back whatever the step got to replace.
      log.end();
      const before = (log.records.images_before ?? '').trim();
      if (before) {
        record(before);
        ctx.log(
          `vibem: the step ended before its containers could be compared; the images they had before are kept for a rollback (VIBEM_PREVIOUS_IMAGE_*): ${before}\n`,
        );
      }
      throw err;
    }
    log.end();
    const replaced = parseOutputsText(res.output ?? '').replaced_images ?? '';
    record(replaced);
    if (replaced) ctx.log(`vibem: replaced ${replaced} (later docker steps of this run get VIBEM_PREVIOUS_IMAGE_*)\n`);
    return res;
  }

  cleanup(runId: string): Promise<void> {
    this.previous.delete(runId);
    this.hostKeys.forgetRun(runId);
    return Promise.resolve();
  }
}

/**
 * `GET /version` of a Docker engine over TLS with a client certificate (VM-2192): its version, or why not: `unreachable`
 * (no connection) or `refused` (the TLS handshake or the engine said no).
 */
export function dockerTlsVersion(
  host: string,
  port: number,
  creds: { ca: string; cert: string; key: string },
  signal?: AbortSignal,
): Promise<{ version: string } | { kind: 'unreachable' | 'refused'; message: string }> {
  return new Promise((resolve) => {
    const req = httpsRequest(
      {
        host,
        port,
        path: '/version',
        method: 'GET',
        ca: creds.ca,
        cert: creds.cert,
        key: creds.key,
        servername: isIP(host) ? undefined : host,
        timeout: 15_000,
        ...(signal ? { signal } : {}),
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => {
          if (body.length < 4096) body += d;
        });
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve({ kind: 'refused', message: `the engine answered ${res.statusCode}` });
            return;
          }
          try {
            const v = JSON.parse(body) as { Version?: string; ApiVersion?: string };
            resolve({ version: `${v.Version ?? '?'}${v.ApiVersion ? ` (API ${v.ApiVersion})` : ''}` });
          } catch {
            resolve({ kind: 'refused', message: "the answer is not a Docker engine's" });
          }
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', (err: NodeJS.ErrnoException) => {
      const unreachable =
        ['ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'EAI_AGAIN'].includes(
          err.code ?? '',
        ) || err.message === 'timed out';
      resolve({ kind: unreachable ? 'unreachable' : 'refused', message: err.message });
    });
    req.end();
  });
}
