/**
 * Container registry setting (task VM-206, SPEC §17.40): resolves the effective `registry` config of the platform or
 * a project into a login target and tests it through a node (`registry.test`, protocol 29). Credentials come from the
 * vault at the moment of the test and travel only to the node, over TLS or loopback; the result never carries them.
 */
import {
  REGISTRY_TEST_PROTOCOL,
  resolveConfig,
  type Config,
  type ConfigOverrides,
  type GitProviderEntry,
  type IntegrationAdapter,
  type IntegrationConfig,
  type Node,
  type NodeRegistryTestResult,
  type Project,
  type RegistryAccess,
  type RegistryTestRequest,
  type RegistryTestResult,
  type RegistryTestVerdict,
  type RegistryFacet,
  type RegistryLoginUse,
  registryBaseImage,
  registryImagePrefix,
  VERSION,
} from '@vibem/shared';
import type { Repositories } from '../db/index.js';
import { HttpError } from '../errors.js';
import type { SecretVault } from '../secrets/index.js';
import type { RegistryTokens } from './builtin/auth.js';
import { BUILTIN_REGISTRY_ORIGIN } from './builtin/http.js';
import { gitlabRegistryOrigin, gitlabUrlOfRegistry } from '../git/gitlab-registry.js';
import { registryProviderFor } from '../integrations/legacy.js';
import { CatalogError, httpRegistryCatalog, type RegistryCatalog } from './catalog.js';
import {
  BUILTIN_NAMESPACE,
  BUILTIN_USERNAME,
  builtinRegistryFacet,
  builtinUsername,
  giteaRegistryFacet,
  ociRegistryFacet,
  withCatalog,
} from './facet.js';

export { BUILTIN_NAMESPACE, BUILTIN_USERNAME, builtinUsername };

/** The node side of the test (NodeService; a fake in unit tests). */
export interface RegistryNodes {
  load(ref: string): Node;
  connectedNodes(): Node[];
  protocolOf(nodeId: string): number | null;
  channelSecure(nodeId: string): boolean;
  registryTest(
    nodeId: string,
    input: { registry: string; image: string; username: string; password: string },
  ): Promise<NodeRegistryTestResult>;
}

export interface RegistryServiceDeps {
  repos: Pick<Repositories, 'projects'> & Partial<Pick<Repositories, 'config' | 'integrations'>>;
  /** The configured git providers (Gitea kind: URL, owner and token). */
  gitProviders: { list(): GitProviderEntry[] };
  vault?: Pick<SecretVault, 'get' | 'reveal'>;
  nodes?: RegistryNodes;
  /** `VIBEM_NODE_SECRETS_INSECURE=1`: credentials may travel over plain ws:// (trusted network). */
  allowInsecure?: boolean;
  now?: () => number;
  /**
   * The master's own registry (task VM-292); absent = kind builtin is not available here (an in-memory test master)
   * and behaves like `none`.
   */
  builtin?: {
    /** `host:port` nodes reach the master by (its TLS port), when `registry.url` does not say; null = unknown. */
    host(): string | null;
    tokens: RegistryTokens;
    /** The master's in-process catalog of its own registry (default: plain HTTP to the in-process origin). */
    catalog?: RegistryCatalog;
  };
  /**
   * The integration adapters (the extension registry, kind `adapter`; task VM-834): the effective setting is served
   * through the `registry` facet of `vibemachine` (built-in), `gitea`/`forgejo` (packages) or the provider an external
   * registry migrated to (`oci` when no adapter of its own is registered). Absent = the same facets built directly.
   */
  adapters?: { get(kind: 'adapter', name: string): IntegrationAdapter | undefined };
  /** A test master's registry: the catalog calls of every facet go here instead (app option `registryCatalog`). */
  catalog?: RegistryCatalog;
}

/** `RegistryTarget.secret` of the built-in registry: no vault secret, the master mints a token per use. */
const BUILTIN_SECRET = '';

/** The node image of one architecture in the registry (task VM-268): `<registry>/<ns>/vibemachine:<version>-<arch>`. */
export function nodeImageRef(registry: string, namespace: string, version: string, arch: string): string {
  return `${registry}/${namespace}/vibemachine:${version}-${arch}`;
}

/** Name of the image the test pushes (one fixed tag, so tests never pile up versions). */
export const REGISTRY_TEST_IMAGE = 'vibem-registry-test:latest';

export interface RegistryTarget {
  kind: Config['registry']['kind'];
  source: 'default' | 'global' | 'project';
  /** Host (and port), e.g. `gitea.example.com`. */
  registry: string;
  namespace: string;
  username: string;
  /** Vault secret name with the token or password. */
  secret: string;
}

const schemeOf = (origin: string): 'http' | 'https' => (origin.startsWith('http:') ? 'http' : 'https');

/** Docker's answers when it speaks TLS to a registry that does not (or not with a certificate it trusts). */
const TLS_FAILURE = /HTTP response to HTTPS client|tls:|x509|certificate/i;

/**
 * The verdict of a registry test, corrected for a plain-HTTP registry (task VM-291): Docker talks HTTPS to every
 * registry outside its `insecure-registries`, so an `http://` registry fails with a TLS error ("server gave HTTP
 * response to HTTPS client", or an x509 error when something on that port answers TLS) — the node only sees an
 * unreachable registry; knowing the configured scheme, that is `insecure_registry` with its hint.
 */
export function plainHttpVerdict(
  verdict: RegistryTestVerdict,
  steps: readonly { status: string; error: string | null }[],
  scheme: 'http' | 'https',
): RegistryTestVerdict {
  if (scheme !== 'http' || verdict !== 'unreachable') return verdict;
  return steps.some((s) => s.status === 'failed' && TLS_FAILURE.test(s.error ?? '')) ? 'insecure_registry' : verdict;
}

const conflict = (message: string, reason: string) => HttpError.conflict(message, { reason });

export class RegistryService {
  private readonly now: () => number;

  constructor(private readonly deps: RegistryServiceDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** The effective registry setting of a project (or the platform's) and where it comes from. */
  effective(project?: Project): { registry: Config['registry']; source: RegistryTarget['source'] } {
    const global = (this.deps.repos.config?.get()?.data ?? {}) as ConfigOverrides;
    const own = (project?.config_overrides ?? {}) as ConfigOverrides;
    const registry = resolveConfig({ global, ...(project ? { project: own } : {}) }).config.registry;
    // The prebuild switch (VM-553) is not part of where the registry is.
    const has = (o: ConfigOverrides) =>
      Object.keys((o as { registry?: object }).registry ?? {}).some((k) => k !== 'prebuild_node_images');
    return { registry, source: project && has(own) ? 'project' : has(global) ? 'global' : 'default' };
  }

  /** Host, namespace and username of the effective setting (no credentials); 409 with a reason when incomplete. */
  location(project?: Project): Omit<RegistryTarget, 'secret'> & { secret: string | null; pullSecret: string | null } {
    const { origin: _o, ...where } = this.locate(project);
    return where;
  }

  /** {@link location} plus the registry's origin (`https://host[:port]`) for the master's own tag lookups (VM-279). */
  locate(
    project?: Project,
  ): Omit<RegistryTarget, 'secret'> & { secret: string | null; pullSecret: string | null; origin: string } {
    const { registry: r, source } = this.effective(project);
    if (r.kind === 'none') {
      throw conflict(
        'no container registry is configured (kind none): every node keeps its own images',
        'not_configured',
      );
    }
    let host: string;
    let origin: string;
    let namespace: string | null;
    let username: string | null;
    let secret: string | null;
    if (r.kind === 'builtin') {
      const builtin = this.deps.builtin;
      if (!builtin) {
        throw conflict(
          'the built-in registry is not available on this master (no data directory): every node keeps its own images',
          'not_configured',
        );
      }
      const own = r.url ? new URL(r.url).host : builtin.host();
      if (!own) {
        throw conflict(
          'the address of the built-in registry is unknown: set registry.url to https://<master host>:<port>',
          'incomplete',
        );
      }
      return {
        kind: r.kind,
        source,
        registry: own,
        namespace: r.namespace ?? BUILTIN_NAMESPACE,
        username: BUILTIN_USERNAME,
        secret: null,
        pullSecret: null,
        origin: BUILTIN_REGISTRY_ORIGIN,
      };
    }
    if (r.kind === 'gitea') {
      const providers = this.deps.gitProviders.list();
      const entry = r.provider
        ? providers.find((p) => p.name === r.provider)
        : (providers.find((p) => p.is_default && p.kind === 'gitea') ?? providers.find((p) => p.kind === 'gitea'));
      if (!entry || entry.kind !== 'gitea' || !entry.url) {
        throw conflict(
          r.provider
            ? `git provider ${r.provider} is not a Gitea with a URL (Settings › Git)`
            : 'no Gitea git provider is configured (Settings › Git)',
          'no_gitea_provider',
        );
      }
      host = new URL(entry.url).host;
      origin = new URL(entry.url).origin;
      namespace = r.namespace ?? entry.owner;
      username = r.username ?? entry.owner;
      secret = r.secret ?? entry.token_secret;
    } else {
      if (!r.url) throw conflict('registry.url is not set', 'incomplete');
      host = new URL(r.url).host;
      origin = new URL(r.url).origin;
      namespace = r.namespace;
      username = r.username;
      secret = r.secret;
    }
    if (!namespace) throw conflict('registry.namespace is not set', 'incomplete');
    if (!username) throw conflict('registry.username is not set', 'incomplete');
    return { kind: r.kind, source, registry: host, namespace, username, secret, pullSecret: r.pull_secret, origin };
  }

  /**
   * The registry facet of the effective setting (task VM-834): the integration adapter of its provider — `vibemachine`
   * for the built-in registry, `gitea` for Gitea packages, the provider an external registry migrated to (§17.44.8;
   * `oci` while that provider has no adapter) — with a config built from the setting and its vault secrets. `host`
   * overrides the built-in registry's address (a joining machine names the master as it reached it). 409 like
   * {@link locate}.
   */
  facet(project?: Project, opts: { host?: string } = {}): RegistryFacet {
    return this.facetAt(this.locate(project), opts.host);
  }

  private facetAt(where: ReturnType<RegistryService['locate']>, hostOverride?: string): RegistryFacet {
    const reveal = (name: string | null): string | null => {
      const vault = this.deps.vault;
      return name && vault?.get(name) ? vault.reveal(name) : null;
    };
    const secret = where.kind === 'builtin' ? null : reveal(where.secret);
    const pull = where.kind === 'builtin' ? null : reveal(where.pullSecret);
    let provider: string;
    let cfg: IntegrationConfig;
    const base = { id: 'registry-setting', name: 'registry', kinds: ['registry'] as const };
    if (where.kind === 'builtin') {
      provider = 'vibemachine';
      cfg = {
        ...base,
        provider,
        url: `https://${hostOverride ?? where.registry}`,
        settings: { namespace: where.namespace },
        auth: { method: 'none', username: null, secret: null, extra: {} },
      };
    } else {
      // A GitLab container registry (VM-837): the gitlab adapter, with the GitLab its catalog API lives on.
      const gitlab = where.kind === 'gitea' ? null : this.gitlabFor(where.origin);
      provider = where.kind === 'gitea' ? 'gitea' : gitlab ? 'gitlab' : registryProviderFor(where.origin);
      if (!this.deps.adapters?.get('adapter', provider)?.facets?.registry) {
        provider = where.kind === 'gitea' ? 'gitea' : 'oci';
      }
      cfg = {
        ...base,
        provider,
        url: provider === 'gitlab' ? gitlab! : where.origin,
        settings:
          where.kind === 'gitea'
            ? { owner: where.namespace, registry_namespace: where.namespace }
            : provider === 'gitlab'
              ? { registry_url: where.origin, registry_namespace: where.namespace }
              : { namespace: where.namespace },
        auth: {
          method: secret ? 'basic' : 'none',
          username: where.username,
          secret,
          extra: pull ? { pull_secret: pull } : {},
        },
      };
    }
    let facet: RegistryFacet;
    try {
      facet = this.buildFacet(provider, cfg);
    } catch (err) {
      if (err instanceof CatalogError || err instanceof Error) throw conflict(err.message, 'incomplete');
      throw err;
    }
    if (!this.deps.catalog) return facet;
    return withCatalog(facet, this.deps.catalog, () => ({
      origin: where.origin,
      username: secret ? where.username : null,
      password: secret,
    }));
  }

  /**
   * The GitLab web URL of a registry origin (VM-837): a GitLab integration whose container registry it is, else
   * gitlab.com for registry.gitlab.com; null = not a GitLab registry.
   */
  private gitlabFor(origin: string): string | null {
    const want = origin.replace(/\/+$/, '').toLowerCase();
    const row = this.deps.repos.integrations
      ?.list()
      .find((r) => r.provider === 'gitlab' && gitlabRegistryOrigin(r)?.toLowerCase() === want);
    return row ? (row.url ?? 'https://gitlab.com') : gitlabUrlOfRegistry(want);
  }

  private buildFacet(provider: string, cfg: IntegrationConfig): RegistryFacet {
    const viaAdapter = this.deps.adapters?.get('adapter', provider)?.facets?.registry;
    if (viaAdapter) return viaAdapter(cfg);
    const catalog = this.deps.catalog ?? httpRegistryCatalog();
    if (provider === 'vibemachine') {
      const builtin = this.deps.builtin;
      if (!builtin) throw new Error('the built-in registry is not available on this master');
      return builtinRegistryFacet(cfg, {
        tokens: builtin.tokens,
        host: () => builtin.host(),
        catalog: builtin.catalog ?? catalog,
        origin: BUILTIN_REGISTRY_ORIGIN,
      });
    }
    return provider === 'gitea' ? giteaRegistryFacet(cfg, catalog) : ociRegistryFacet(cfg, catalog);
  }

  /** Login target of the effective setting; 409 with a reason when it cannot be tested. */
  target(project?: Project): RegistryTarget {
    const { pullSecret: _p, secret, ...where } = this.location(project);
    if (where.kind === 'builtin') return { ...where, secret: BUILTIN_SECRET };
    if (!secret) throw conflict('no registry token: set registry.secret', 'credentials_missing');
    if (this.deps.vault && !this.deps.vault.get(secret)) {
      throw conflict(`the vault has no secret ${secret} (registry.secret)`, 'credentials_missing');
    }
    return { ...where, secret };
  }

  /**
   * The password for a login to `target`: the vault secret's value, or for the built-in registry a token the master
   * signs now for `repos` (relative to the namespace; pull + push) that expires after `ttlMs`.
   */
  password(target: RegistryTarget, use: Omit<RegistryLoginUse, 'repos'> & { repos: string[] }): string {
    if (target.kind === 'builtin' && !this.deps.builtin) {
      throw conflict('the built-in registry is not available on this master', 'not_configured');
    }
    if (target.kind !== 'builtin' && !this.deps.vault) {
      throw new HttpError(503, 'unavailable', 'the secrets vault is not available on this master');
    }
    const facet = this.facetAt({
      ...target,
      secret: target.kind === 'builtin' ? null : target.secret,
      pullSecret: null,
      origin: target.kind === 'builtin' ? BUILTIN_REGISTRY_ORIGIN : `https://${target.registry}`,
    });
    // Only the built-in registry has a pull-only login of its own here; elsewhere the write secret, as before.
    const password = facet.login({ ...use, pullOnly: target.kind === 'builtin' && use.pullOnly === true }).password;
    if (!password) throw conflict(`the vault has no secret ${target.secret} (registry.secret)`, 'credentials_missing');
    return password;
  }

  /** The built-in registry's `host:port` when it is the platform registry (nodes trust the CA for it), else null. */
  builtinHost(): string | null {
    try {
      const where = this.locate();
      return where.kind === 'builtin' ? where.registry : null;
    } catch {
      return null;
    }
  }

  /** The node image repository of the platform setting (`<namespace>/vibemachine`), null without a registry. */
  nodeImageRepository(): string | null {
    try {
      return `${this.locate().namespace}/vibemachine`.toLowerCase();
    } catch {
      return null;
    }
  }

  /**
   * Where a machine joining as a node pulls the node image of its architecture (task VM-268):
   * `<registry>/<namespace>/vibemachine:<version>-<arch>`, with the read-only `registry.pull_secret` (null = an
   * anonymous pull). Null when no registry is configured or the setting is incomplete; the write token is never
   * handed out.
   */
  nodeImagePull(
    arch: string,
    version: string = VERSION,
    /** The `host:port` the machine reached the master by (the built-in registry is served there). */
    requestHost?: string,
    /** Repositories the built-in registry's pull token covers (a node update pulls the run image too, VM-448). */
    repos: string[] = ['vibemachine'],
  ): {
    image: string;
    registry: string;
    username: string | null;
    password: string | null;
    /** `http` for a plain-HTTP registry: Docker refuses it unless trusted (VM-291), the join script then hints. */
    scheme: 'http' | 'https';
    /** The registry serves the internal CA's certificate: the machine trusts it in `/etc/docker/certs.d` (VM-292). */
    ca: boolean;
  } | null {
    let where: ReturnType<RegistryService['locate']>;
    try {
      where = this.locate();
    } catch {
      return null;
    }
    if (where.kind === 'builtin') {
      const { registry: r } = this.effective();
      const fromRequest = requestHost && /^[A-Za-z0-9.:[\]-]{1,255}$/.test(requestHost) && !requestHost.includes('..');
      const registry = !r.url && fromRequest ? requestHost : where.registry;
      const target = { ...where, registry, secret: BUILTIN_SECRET };
      const password = this.password(target, { sub: 'join', repos, ttlMs: 3_600_000, pullOnly: true });
      return {
        image: nodeImageRef(registry, where.namespace, version, arch),
        registry,
        username: builtinUsername(registry, password),
        password,
        scheme: 'https',
        ca: true,
      };
    }
    // The read-only pull secret through the facet (VM-834), else an anonymous pull; never the write secret.
    let login: { username: string | null; password: string | null };
    try {
      login = this.facetAt(where).login({ sub: 'join', repos, ttlMs: 3_600_000, pullOnly: true });
    } catch {
      login = { username: null, password: null };
    }
    return {
      image: nodeImageRef(where.registry, where.namespace, version, arch),
      registry: where.registry,
      username: login.password ? login.username : null,
      password: login.password,
      scheme: schemeOf(where.origin),
      ca: false,
    };
  }

  /**
   * The project's images in its effective registry with the write credential (task VM-208): what a node needs to push
   * and pull `<registry>/<namespace>/<project>-<image>:<tag>` and the pinned base image. Null with the 409 reason when
   * there is no usable setting (`not_configured` for kind none: nothing changes) or the vault lacks the secret.
   */
  imageAccess(project: Project): { access: RegistryAccess; reason: null } | { access: null; reason: string } {
    const { vault } = this.deps;
    try {
      const target = this.target(project);
      if (!vault && target.kind !== 'builtin') return { access: null, reason: 'credentials_missing' };
      const password = this.password(target, {
        sub: `project:${project.slug}`,
        repos: [`${project.slug}-*`, 'vibemachine-run'],
        ttlMs: 24 * 3_600_000,
      });
      return {
        access: {
          registry: target.registry,
          prefix: registryImagePrefix(target.registry, target.namespace, project.slug),
          base_image: registryBaseImage(target.registry, target.namespace, VERSION),
          // Built-in: a header-safe login name for nodes before the VM-532 fix (their run-image pulls and deploy pushes).
          username: target.kind === 'builtin' ? builtinUsername(target.registry, password) : target.username,
          password,
        },
        reason: null,
      };
    } catch (err) {
      const reason = err instanceof HttpError ? (err.details as { reason?: unknown } | undefined)?.reason : undefined;
      return { access: null, reason: typeof reason === 'string' ? reason : 'failed' };
    }
  }

  /** `POST /registry/test`: login, push and pull of a tiny image through a node. */
  async test(req: RegistryTestRequest): Promise<RegistryTestResult> {
    const project = req.project ? this.project(req.project) : undefined;
    const target = this.target(project);
    const scheme = schemeOf(this.locate(project).origin);
    const { nodes, vault } = this.deps;
    if (!nodes || (!vault && target.kind !== 'builtin'))
      throw new HttpError(503, 'unavailable', 'registry tests are not available on this master');
    const node = this.pickNode(nodes, req.node);
    const image = `${target.registry}/${target.namespace}/${REGISTRY_TEST_IMAGE}`;
    const started = this.now();
    const res = await nodes.registryTest(node.id, {
      registry: target.registry,
      image,
      username: target.username,
      password: this.password(target, { sub: 'test', repos: ['vibem-registry-test'], ttlMs: 900_000 }),
    });
    return {
      verdict: plainHttpVerdict(res.verdict, res.steps, scheme),
      steps: res.steps,
      kind: target.kind,
      registry: target.registry,
      image,
      username: target.username,
      source: target.source,
      node_id: node.id,
      node_name: node.name,
      at: new Date(this.now()).toISOString(),
      ms: Math.max(0, this.now() - started),
    };
  }

  private project(ref: string): Project {
    const p = this.deps.repos.projects.resolve(ref);
    if (!p) throw HttpError.notFound('project not found');
    return p;
  }

  /**
   * The node for a registry operation (task VM-277): connected, at least `minProto`, and — when credentials travel —
   * on a TLS or loopback channel. 409 with `node_unavailable`, `node_outdated` or `insecure` otherwise.
   */
  nodeFor(ref: string, opts: { minProto: number; what: string; credentials: boolean }): Node {
    const nodes = this.deps.nodes;
    if (!nodes) throw new HttpError(503, 'unavailable', 'nodes are not available on this master');
    return this.pickNode(nodes, ref, opts);
  }

  /** The asked node, else a connected one that speaks the protocol over a secure channel (ready first). */
  private pickNode(
    nodes: RegistryNodes,
    ref: string | undefined,
    opts: { minProto: number; what: string; credentials: boolean } = {
      minProto: REGISTRY_TEST_PROTOCOL,
      what: 'test registries',
      credentials: true,
    },
  ): Node {
    const secure = (id: string) => !opts.credentials || this.deps.allowInsecure === true || nodes.channelSecure(id);
    const insecure = (name: string) =>
      conflict(
        `node ${name} is connected over plain ws://; registry credentials only travel over TLS or loopback (connect ` +
          'the node with an https:// master URL, or set VIBEM_NODE_SECRETS_INSECURE=1 on the master for a trusted ' +
          'network)',
        'insecure',
      );
    const able = (id: string) => (nodes.protocolOf(id) ?? 0) >= opts.minProto;
    if (ref) {
      const node = nodes.load(ref);
      const proto = nodes.protocolOf(node.id);
      if (proto === null) throw conflict(`node ${node.name} is not connected`, 'node_unavailable');
      if (!able(node.id)) {
        throw conflict(`node ${node.name} speaks protocol ${proto}; update it to ${opts.what}`, 'node_outdated');
      }
      if (!secure(node.id)) throw insecure(node.name);
      return node;
    }
    const capable = nodes.connectedNodes().filter((n) => able(n.id));
    const candidates = capable.filter((n) => secure(n.id));
    const node = candidates.find((n) => n.status === 'ready') ?? candidates[0];
    if (node) return node;
    if (capable[0]) throw insecure(capable[0].name);
    throw conflict(`no connected node can ${opts.what} (protocol ${opts.minProto} or newer)`, 'node_unavailable');
  }
}
