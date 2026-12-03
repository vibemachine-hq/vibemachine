/**
 * The node image without a joined node of that architecture (task VM-292, SPEC §17.40): the owner gets a line
 * `curl -fsSL http://<master>/bootstrap/build-node-image/<token> | sudo sh` to run on any Docker machine of the missing
 * architecture (typically the first amd64 one). The script pins the master's internal CA by the fingerprint baked into
 * it (like the provisioning bootstrap, decision 44), puts the CA into `/etc/docker/certs.d/<registry>/ca.crt`,
 * downloads the master's build context over that TLS, builds `images/vibemachine/Dockerfile` natively with BuildKit
 * from a temp dir, checks the architecture and pushes `<registry>/<ns>/vibemachine:<version>-<sha>-<arch>` (VM-533; plus
 * the moving aliases `<version>-<arch>`, `latest-<arch>`) with the token in
 * a throwaway Docker config. The token is a master-signed registry token: push and pull of the node image repository
 * and the build context, valid 2 h, nothing else; it is never stored.
 */
import { HttpError } from '../errors.js';
import { bootstrapUrl, type BootstrapUrlInput } from '../nodes/bootstrap-url.js';
import { buildIdent, buildTag, type NodeImageBootstrap } from '@vibem/shared';
import { REGISTRY_TOKEN_PREFIX, type RegistryTokens } from './builtin/auth.js';
import type { RegistryService } from './service.js';

export const BUILD_SCRIPT_TTL_MS = 2 * 3_600_000;
/** A Host the script may embed: a DNS name or IPv4 with an optional port, or a bracketed IPv6. */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;
const TOKEN_RE = /^vmreg_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export interface NodeImageBootstrapperDeps {
  registry: Pick<RegistryService, 'locate'>;
  tokens: RegistryTokens;
  ca: () => { fingerprint: string } | null;
  sourceTarball: () => string | null;
  build: { version: string; commit: string | null; dirty?: boolean | null };
  address: Omit<BootstrapUrlInput, 'requestHost' | 'certHosts'> & { certHosts?: () => string[] };
  now?: () => number;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const conflict = (message: string, reason: string) => HttpError.conflict(message, { reason });

export class NodeImageBootstrapper {
  private readonly now: () => number;

  constructor(private readonly deps: NodeImageBootstrapperDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** `POST /registry/node-image-bootstrap`: the line, or 409 with a reason. */
  create(requestHost: string | undefined): NodeImageBootstrap & { warning: string | null } {
    const where = this.deps.registry.locate();
    if (where.kind !== 'builtin') {
      throw conflict(
        `the platform registry is ${where.kind}, not the built-in one: build on a node (vibem node image build) or ` +
          'push to that registry by hand',
        'not_builtin',
      );
    }
    const ca = this.deps.ca();
    if (!ca) throw conflict('this master has no internal TLS (VIBEM_NODE_TLS is off)', 'no_tls');
    if (!this.deps.sourceTarball()) {
      throw conflict(
        'this master has no build context to send (it does not run from its image; set VIBEM_NODE_SOURCE_TARBALL)',
        'no_source',
      );
    }
    const at = bootstrapUrl({
      ...this.deps.address,
      requestHost,
      certHosts: this.deps.address.certHosts?.() ?? [],
    });
    const name = `${where.namespace}/vibemachine`.toLowerCase();
    const token = this.deps.tokens.mint({
      sub: 'build-script',
      repos: [name],
      actions: ['pull', 'push'],
      source: true,
      ttlMs: BUILD_SCRIPT_TTL_MS,
    });
    const url = `${at.origin}/bootstrap/build-node-image/${token}`;
    return {
      command: `curl -fsSL ${url} | sudo sh`,
      url,
      image: `${new URL(at.origin).host}/${name}`,
      // The tag stem of the master's build (VM-533): `<version>-<short sha>`.
      version: buildTag(this.deps.build) ?? this.deps.build.version,
      expires_at: new Date(this.now() + BUILD_SCRIPT_TTL_MS).toISOString(),
      ca_fingerprint: ca.fingerprint,
      warning: at.warning,
    };
  }

  /** Whether a token may download the build context (a live build-script token). */
  sourceAllowed(token: string): boolean {
    return TOKEN_RE.test(token) && this.deps.tokens.verify(token)?.source === true;
  }

  /** `GET /bootstrap/build-node-image/<token>`: the script, or one that only says why it cannot run. */
  script(token: string, host: string | undefined): string {
    if (!token.startsWith(REGISTRY_TOKEN_PREFIX) || !this.sourceAllowed(token)) {
      return refusal('this build link is invalid or expired — create a new one (Settings › Registry › Node images)');
    }
    const claims = this.deps.tokens.verify(token)!;
    const ca = this.deps.ca();
    if (!ca) return refusal('this master serves no internal TLS');
    if (!host || !HOST_RE.test(host)) return refusal('the master address in this request is not usable');
    try {
      if (this.deps.registry.locate().kind !== 'builtin') {
        return refusal('the platform registry is no longer the built-in one');
      }
    } catch (err) {
      return refusal(`no registry: ${(err as Error).message}`);
    }
    // The registry is the master's port the machine reaches it by: the curl over the pinned TLS proves the
    // certificate covers that name, so Docker accepts it with the CA in certs.d.
    const registry = host;
    return buildScript({
      host,
      registry,
      image: `${registry}/${claims.repos[0]}`,
      token,
      caSha256: ca.fingerprint.replace(/^sha256:/, ''),
      version: buildTag(this.deps.build) ?? this.deps.build.version,
      // Moving aliases (VM-533) and the build identity for the labels.
      aliases: [...new Set([buildTag(this.deps.build) ? this.deps.build.version : null, 'latest'])].filter(
        (a): a is string => a !== null,
      ),
      ident: buildIdent(this.deps.build),
      commit:
        this.deps.build.commit && /^[A-Za-z0-9._/-]{1,100}$/.test(this.deps.build.commit) ? this.deps.build.commit : '',
      expiresAt: new Date(claims.exp).toISOString(),
    });
  }
}

function refusal(message: string): string {
  return `#!/bin/sh\nprintf 'vibemachine: %s\\n' ${q(message)} >&2\nexit 1\n`;
}

/** The build script (exported for tests). Values must already be validated. */
export function buildScript(v: {
  host: string;
  registry: string;
  image: string;
  token: string;
  caSha256: string;
  version: string;
  /** Moving alias stems (VM-533): each `<alias>-<arch>` is pushed as the same image. */
  aliases?: string[];
  /** `<version>+<short sha>` (VM-533): build arg `VIBEM_BUILD_VERSION`. */
  ident?: string;
  commit: string;
  expiresAt: string;
}): string {
  return `#!/bin/sh
# VibeMachine: build the node image for this machine's architecture and push it into the master's built-in registry
# (SPEC §17.40, task VM-292). Generated for one build token (expires ${v.expiresAt}).
# Run as: curl -fsSL http://<master>/bootstrap/build-node-image/<token> | sudo sh
set -eu
MASTER_HOST=${q(v.host)}
REGISTRY=${q(v.registry)}
IMAGE=${q(v.image)}
VERSION=${q(v.version)}
ALIASES=${q((v.aliases ?? []).join(' '))}
IDENT=${q(v.ident ?? '')}
COMMIT=${q(v.commit)}
CA_SHA256=${q(v.caSha256)}
TOKEN=${q(v.token)}

say() { printf 'vibemachine: %s\\n' "$*" >&2; }
fail() { say "$*"; exit 1; }

[ "$(id -u)" = 0 ] || fail 'run it as root: curl -fsSL ... | sudo sh'
for tool in curl docker tar gzip base64 sha256sum mktemp; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"
done
docker version >/dev/null 2>&1 || fail 'the Docker daemon is not reachable'
case "$(docker version --format '{{.Server.Arch}}' 2>/dev/null)" in
  amd64|x86_64) ARCH=amd64 ;;
  arm64|aarch64) ARCH=arm64 ;;
  *) fail "Docker's architecture $(docker version --format '{{.Server.Arch}}') is not supported (arm64 and amd64 only)" ;;
esac
TAG="$IMAGE:$VERSION-$ARCH"
say "building $TAG on this machine"

TMP=$(mktemp -d)
trap 'docker --config "$TMP/docker" logout "$REGISTRY" >/dev/null 2>&1 || true; rm -rf "$TMP"' EXIT
curl -fsS --max-time 30 "http://$MASTER_HOST/bootstrap/ca.pem" -o "$TMP/ca.pem" \\
  || fail "cannot reach the master at http://$MASTER_HOST"
GOT=$(sed '/-----/d' "$TMP/ca.pem" | tr -d '\\r\\n ' | base64 -d 2>/dev/null | sha256sum | cut -d' ' -f1)
[ "$GOT" = "$CA_SHA256" ] || fail "the master's CA does not match this line (expected sha256:$CA_SHA256, got sha256:$GOT); someone may be in between, aborting"
say "master CA verified (sha256:$CA_SHA256)"

# Docker trusts the registry by this file, read at every pull and push: no daemon.json change, no restart.
mkdir -p "/etc/docker/certs.d/$REGISTRY"
cp "$TMP/ca.pem" "/etc/docker/certs.d/$REGISTRY/ca.crt"
say "Docker trusts the master's registry: /etc/docker/certs.d/$REGISTRY/ca.crt"

curl -fsS --max-time 1800 --cacert "$TMP/ca.pem" "https://$MASTER_HOST/bootstrap/build-node-image/$TOKEN/source.tar.gz" \\
  -o "$TMP/source.tar.gz" || fail "cannot download the build context from https://$MASTER_HOST"
mkdir "$TMP/src"
tar -xzf "$TMP/source.tar.gz" -C "$TMP/src" || fail 'the build context is damaged'
rm -f "$TMP/source.tar.gz"

DOCKER_BUILDKIT=1 docker build --progress plain -f "$TMP/src/images/vibemachine/Dockerfile" \\
  --build-arg "VIBEM_BUILD_COMMIT=$COMMIT" --build-arg "VIBEM_BUILD_VERSION=$IDENT" \\
  --label "vibem.node-image=$VERSION" -t "$TAG" "$TMP/src" \\
  || fail 'the build failed (the output above says why)'
BUILT=$(docker image inspect --format '{{.Architecture}}' "$TAG")
[ "$BUILT" = "$ARCH" ] || fail "the built image is $BUILT, not $ARCH"

mkdir -p "$TMP/docker"
printf '%s\\n' "$TOKEN" | docker --config "$TMP/docker" login --username vibem --password-stdin "$REGISTRY" >/dev/null \\
  || fail "login to $REGISTRY failed"
docker --config "$TMP/docker" push "$TAG" || fail "push to $REGISTRY failed"
# The moving aliases (<version>-<arch>, latest-<arch>) now name this build; joins and updates use $TAG itself.
for ALIAS in $ALIASES; do
  docker tag "$TAG" "$IMAGE:$ALIAS-$ARCH"
  docker --config "$TMP/docker" push "$IMAGE:$ALIAS-$ARCH" >/dev/null || fail "push of $IMAGE:$ALIAS-$ARCH failed"
done
say "pushed $TAG: machines of this architecture can join now (Nodes › Add node)"
`;
}
