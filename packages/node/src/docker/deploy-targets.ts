/**
 * Node deploy targets (VM-230, part 1 of VM-110): what a deployment job on this node may do with the host's Docker.
 * The owner writes them on the host into `<node data dir>/deploy-targets.json` — a file no run, script or master can
 * write (the node data dir is never mounted into a container), so a master can only *name* a target, never widen one:
 *
 * ```json
 * { "targets": { "dev": {
 *     "compose_project": "vibem-dev",
 *     "ports": [3100],
 *     "binds": ["/var/run/docker.sock", "/home/user/.local/share/vibemachine/node"],
 *     "volumes": ["vibem-dev-data"],
 *     "image_repos": ["vibemachine:deploy-*", "vibemachine-run:dev-*"],
 *     "env": { "VIBEM_DEV_URL": "http://192.0.2.5:3100", "VIBEM_DEV_NODE_DATA": "/home/user/.local/share/vibemachine/node" } } } }
 * ```
 *
 * A deploy container of target `dev` gets a Docker socket (`deploy-proxy.ts`) that reaches only containers, networks
 * and volumes of compose project `vibem-dev`, publishes only the listed host ports, binds only the listed host paths
 * and builds, tags and removes only the listed image tags (`repo` = every tag, `repo:prefix*` = tags with that prefix). A target naming the compose project the node itself runs in
 * (the instance hosting it, e.g. prod) is refused: an instance never deploys itself (DOGFOODING).
 */
import { readFile } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';

export const DEPLOY_TARGETS_FILE = 'deploy-targets.json';

export interface DeployTarget {
  name: string;
  /** Compose project (`com.docker.compose.project`) the target's containers, networks and volumes belong to. */
  composeProject: string;
  /** Host ports its containers may publish. */
  ports: number[];
  /** Host paths its containers may bind-mount (exact path or anything below it). */
  binds: string[];
  /** Named volumes outside the `<project>_` prefix it may use (e.g. an explicit `name:` in the compose file). */
  volumes: string[];
  /**
   * Image tags it may write (build `-t`, `docker tag`) and remove (`docker rmi`): a repository (every tag) or
   * `<repository>:<tag prefix>*` (VM-232). Builds without a tag, pulls and inspects are always allowed.
   */
  imageRepos: string[];
  /** Extra environment of the deploy container (host-specific values for the deploy command). */
  env: Record<string, string>;
}

export interface DeployTargets {
  targets: Map<string, DeployTarget>;
  /** Entries left out, with the reason (logged by the node, shown in its capabilities). */
  refused: { name: string; reason: string }[];
}

const NAME = /^[a-z][a-z0-9-]{0,31}$/;
/** Compose project names: lowercase letters, digits, `-` and `_`, starting with a letter or digit. */
const COMPOSE_PROJECT = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const VOLUME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
/** A repository (`vibemachine`, `registry:5000/app`) or `<repository>:<tag prefix>*` (`vibemachine:deploy-*`). */
const IMAGE_REPO = /^[a-z0-9][a-z0-9._/:-]{0,254}$|^[a-z0-9][a-z0-9._/:-]{0,254}:[A-Za-z0-9_.-]{0,127}\*$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;

const strings = (v: unknown): string[] | null =>
  v === undefined ? [] : Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;

/** One target entry, or the reason it is refused. */
function parseTarget(name: string, raw: unknown, ownProject: string | undefined): DeployTarget | string {
  if (!NAME.test(name)) return 'the name must be lowercase letters, digits and -';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'not an object';
  const t = raw as Record<string, unknown>;
  const project = t.compose_project;
  if (typeof project !== 'string' || !COMPOSE_PROJECT.test(project)) return 'compose_project is missing or invalid';
  if (ownProject && project === ownProject) {
    return `compose_project ${project} is the instance this node runs in: an instance never deploys itself`;
  }
  const ports = t.ports === undefined ? [] : t.ports;
  if (!Array.isArray(ports) || !ports.every((p) => Number.isInteger(p) && p >= 1 && p <= 65535)) {
    return 'ports must be a list of port numbers';
  }
  const binds = strings(t.binds);
  if (!binds) return 'binds must be a list of host paths';
  const trim = (p: string) => p.replace(/(.)\/+$/, '$1');
  for (const b of binds) {
    if (!isAbsolute(b) || trim(normalize(b)) !== trim(b)) return `bind ${b} must be an absolute, normalised path`;
    if (trim(b) === '/') return 'bind / is not allowed';
  }
  const volumes = strings(t.volumes);
  if (!volumes || !volumes.every((v) => VOLUME.test(v))) return 'volumes must be a list of volume names';
  const repos = strings(t.image_repos);
  if (!repos || !repos.every((r) => IMAGE_REPO.test(r))) return 'image_repos must be a list of image repositories';
  const env = t.env === undefined ? {} : t.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return 'env must be an object';
  for (const [k, v] of Object.entries(env)) {
    if (!ENV_NAME.test(k) || typeof v !== 'string') return `env ${k} must be an UPPER_CASE name with a string value`;
  }
  return {
    name,
    composeProject: project,
    ports: [...new Set(ports as number[])],
    binds: binds.map(trim),
    volumes,
    imageRepos: repos,
    env: env as Record<string, string>,
  };
}

/** Parses the file's content; `ownProject` = the compose project of the instance the node runs in (refused). */
export function parseDeployTargets(raw: unknown, ownProject?: string): DeployTargets {
  const out: DeployTargets = { targets: new Map(), refused: [] };
  const targets = (raw as { targets?: unknown } | null)?.targets;
  if (!targets || typeof targets !== 'object' || Array.isArray(targets)) {
    out.refused.push({ name: '*', reason: 'the file needs a "targets" object' });
    return out;
  }
  for (const [name, entry] of Object.entries(targets)) {
    const t = parseTarget(name, entry, ownProject);
    if (typeof t === 'string') out.refused.push({ name, reason: t });
    else out.targets.set(name, t);
  }
  return out;
}

/** Reads `<dataDir>/deploy-targets.json`; a missing file = no targets. */
export async function loadDeployTargets(dataDir: string, ownProject?: string): Promise<DeployTargets> {
  let text: string;
  try {
    text = await readFile(join(dataDir, DEPLOY_TARGETS_FILE), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { targets: new Map(), refused: [] };
    return { targets: new Map(), refused: [{ name: '*', reason: `unreadable: ${(err as Error).message}` }] };
  }
  try {
    return parseDeployTargets(JSON.parse(text) as unknown, ownProject);
  } catch (err) {
    return { targets: new Map(), refused: [{ name: '*', reason: `invalid JSON: ${(err as Error).message}` }] };
  }
}

/**
 * The compose project of the container this process runs in (`HOSTNAME` is the container id in Docker), if any:
 * `inspect` asks the daemon for a container's labels.
 */
export async function ownComposeProject(
  inspect: (id: string) => Promise<Record<string, string> | null>,
  hostname = process.env.HOSTNAME,
): Promise<string | undefined> {
  if (!hostname) return undefined;
  const labels = await inspect(hostname).catch(() => null);
  return labels?.['com.docker.compose.project'] || undefined;
}

/**
 * The node's deploy targets as the node uses them (task VM-231): loaded at start (the hello advertises the names) and
 * again for every deployment, so an edited file applies to the next deployment; the hello lists the new names after
 * the next reconnect (or restart).
 */
export class DeployTargetSource {
  private last: DeployTargets = { targets: new Map(), refused: [] };

  constructor(
    private readonly opts: {
      dataDir: string;
      /** The compose project of the instance the node runs in (refused as a target). */
      ownProject?: () => Promise<string | undefined>;
      log?: (msg: string) => void;
    },
  ) {}

  /** Reads the file again; logs refused entries. */
  async load(): Promise<DeployTargets> {
    const own = await this.opts.ownProject?.().catch(() => undefined);
    const loaded = await loadDeployTargets(this.opts.dataDir, own);
    for (const r of loaded.refused) this.opts.log?.(`deploy target ${r.name} refused: ${r.reason}`);
    this.last = loaded;
    return loaded;
  }

  /** Names of the targets of the last load (for the hello). */
  names(): string[] {
    return [...this.last.targets.keys()].sort();
  }

  /** Entries the last load refused, with why (for the hello, VM-257). */
  refused(): { name: string; reason: string }[] {
    return [...this.last.refused];
  }

  /** A target, read fresh from the file. */
  async get(name: string): Promise<DeployTarget | undefined> {
    return (await this.load()).targets.get(name);
  }
}
