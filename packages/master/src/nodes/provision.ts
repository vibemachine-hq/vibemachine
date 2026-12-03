/**
 * Autonomous "Add node" (SPEC §17.36, task 420): one-time provisioning tokens and the bootstrap line
 * `curl -fsSL http://<master>/bootstrap/<token> | sudo sh`.
 *
 * The script it serves checks the machine (root, Linux with systemd, a full distribution — not an immutable/console OS
 * like SteamOS or an ostree system — arm64/amd64), fetches the master's internal CA and compares its SHA-256 with the
 * fingerprint baked into the script (decision 44), then downloads the provisioning probe over HTTPS that trusts only
 * that CA, installs it as `vibem-probe.service` with the token in a root-only env file, and starts it. The probe uses
 * the token up when it registers (task 503); until then a token may be fetched again (a failed attempt can be
 * retried). Tokens live at most one hour; only their hash is stored. The plain-HTTP fetch of the script itself is
 * trusted like the rest of the LAN setup — everything after it is pinned to the CA.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Repositories } from '../db/index.js';
import type { ProvisionTokenRecord } from '../db/repositories/system.js';
import { HttpError } from '../errors.js';
import { bootstrapUrl } from './bootstrap-url.js';

export const PROVISION_TOKEN_PREFIX = 'vbm_prov_';
/** Longest and default lifetime of a provisioning token (SPEC §17.36: short-lived, 1 h). */
export const PROVISION_TOKEN_TTL_S = 3600;
const TOKEN_RE = /^vbm_prov_[0-9a-f]{40}$/;
/** A Host header the script may embed: a DNS name or IPv4 with an optional port, or a bracketed IPv6. */
const HOST_RE = /^(?:[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?|\[[0-9A-Fa-f:.]{2,45}\])(?::\d{1,5})?$/;
export const PROBE_ARCHES = ['arm64', 'amd64'] as const;
export type ProbeArch = (typeof PROBE_ARCHES)[number];

export interface ProvisionServiceOptions {
  repos: Pick<Repositories, 'provisionTokens'>;
  /** The master's internal CA (null without node TLS: autonomous provisioning needs it). */
  ca: () => { pem: string; fingerprint: string } | null;
  /** Where the probe builds live (`vibem-probe-<arch>.gz`, task 504: `packages/node/build-probe.mjs`). */
  probeDir?: string;
  /** Names and addresses in the served certificate (the UI warns when its address is not one, task VM-81). */
  certHosts?: () => string[];
  /** Addresses for the bootstrap line when the owner reached the master over loopback (task VM-201). */
  address?: { runMasterUrl?: string | undefined; publicHosts?: readonly string[]; listenPort: number };
  now?: () => number;
}

export interface ProvisionTokenCreated {
  id: string;
  name: string;
  token: string;
  expires_at: string;
  ca_fingerprint: string;
  /** Path of the bootstrap script on this master (`/bootstrap/<token>`). */
  bootstrap_path: string;
  /** Names and addresses in the master's certificate (task VM-81). */
  cert_hosts: string[];
  /** The whole URL for the bootstrap line, on the best address the master knows (task VM-201). */
  bootstrap_url: string;
  /** Why the owner should check that address (not the one they reached the master by), else null. */
  bootstrap_warning: string | null;
}

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');

/** Single-quoted for sh (the values are validated; this is defence in depth). */
const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export class ProvisionService {
  private readonly now: () => number;

  constructor(private readonly opts: ProvisionServiceOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** `POST /nodes/provision-tokens` (owner): a token for one bootstrap line. */
  create(
    input: { name?: string | undefined; expires_in_s?: number | undefined },
    actor: string,
    /** `Host` header of the creating request: the address the owner reached the master by. */
    requestHost?: string,
    /** Binds the token (and the probe it registers) to a run's test machine (task VM-535). */
    testMachine?: { run_id: string; id: string },
  ): ProvisionTokenCreated {
    const ca = this.opts.ca();
    if (!ca) {
      throw new HttpError(
        409,
        'conflict',
        'autonomous provisioning needs the master’s internal TLS (VIBEM_NODE_TLS is off); add the node manually',
        { reason: 'no_node_tls' },
      );
    }
    const ttl = input.expires_in_s ?? PROVISION_TOKEN_TTL_S;
    if (!Number.isInteger(ttl) || ttl < 60 || ttl > PROVISION_TOKEN_TTL_S) {
      throw HttpError.badRequest(`expires_in_s must be 60–${PROVISION_TOKEN_TTL_S}`);
    }
    this.opts.repos.provisionTokens.prune(new Date(this.now() - 24 * 3600_000).toISOString());
    const token = PROVISION_TOKEN_PREFIX + randomBytes(20).toString('hex');
    const name = input.name?.trim().slice(0, 100) || 'new node';
    const rec = this.opts.repos.provisionTokens.create({
      name,
      hash: hashOf(token),
      expires_at: new Date(this.now() + ttl * 1000).toISOString(),
      created_by: actor,
      ...(testMachine ? { test_run_id: testMachine.run_id, test_machine_id: testMachine.id } : {}),
    });
    const certHosts = this.opts.certHosts?.() ?? [];
    const where = bootstrapUrl({
      requestHost,
      runMasterUrl: this.opts.address?.runMasterUrl,
      publicHosts: this.opts.address?.publicHosts ?? [],
      certHosts,
      listenPort: this.opts.address?.listenPort ?? 3100,
    });
    return {
      id: rec.id,
      name,
      token,
      expires_at: rec.expires_at,
      ca_fingerprint: ca.fingerprint,
      bootstrap_path: `/bootstrap/${token}`,
      cert_hosts: certHosts,
      bootstrap_url: `${where.origin}/bootstrap/${token}`,
      bootstrap_warning: where.warning,
    };
  }

  /** The live (unused, unexpired) token record, else undefined. */
  live(token: string): ProvisionTokenRecord | undefined {
    if (!TOKEN_RE.test(token)) return undefined;
    const rec = this.opts.repos.provisionTokens.byHash(hashOf(token));
    if (!rec || rec.used_at !== null || Date.parse(rec.expires_at) <= this.now()) return undefined;
    return rec;
  }

  /** Uses a token up (the probe's registration, task 503): the record, or undefined when it is not live any more. */
  consume(token: string): ProvisionTokenRecord | undefined {
    const rec = this.live(token);
    if (!rec || !this.opts.repos.provisionTokens.use(rec.id, new Date(this.now()).toISOString())) return undefined;
    return rec;
  }

  /** The CA PEM the script checks (`GET /bootstrap/ca.pem`), or null without node TLS. */
  caPem(): string | null {
    return this.opts.ca()?.pem ?? null;
  }

  /** The gzipped probe build for an arch, if this master has one (task 504). */
  probeFile(arch: string): string | null {
    if (!(PROBE_ARCHES as readonly string[]).includes(arch) || !this.opts.probeDir) return null;
    const file = join(this.opts.probeDir, `vibem-probe-${arch}.gz`);
    return existsSync(file) ? file : null;
  }

  /**
   * `GET /bootstrap/<token>` (public): the script for a live token — or a script that only explains why it cannot
   * run (`curl -f` would hide a 4xx body; the owner sees this message instead).
   */
  script(token: string, host: string | undefined): string {
    const rec = this.live(token);
    const ca = this.opts.ca();
    if (!rec)
      return refusal('this bootstrap link is invalid, used or expired — create a new one under Nodes › Add node');
    if (!ca) return refusal('this master serves no internal TLS (VIBEM_NODE_TLS is off); add the node manually');
    if (!host || !HOST_RE.test(host)) return refusal('the master address in this request is not usable');
    return bootstrapScript({
      host,
      token,
      caSha256: ca.fingerprint.replace(/^sha256:/, ''),
      expiresAt: rec.expires_at,
    });
  }
}

function refusal(message: string): string {
  return `#!/bin/sh\nprintf 'vibemachine: %s\\n' ${q(message)} >&2\nexit 1\n`;
}

/** The bootstrap script (exported for tests). Values must already be validated. */
export function bootstrapScript(v: { host: string; token: string; caSha256: string; expiresAt: string }): string {
  return `#!/bin/sh
# VibeMachine node bootstrap (SPEC §17.36): installs the provisioning probe and connects it to the master.
# Generated for one provisioning token (expires ${v.expiresAt}). Run as: curl -fsSL http://<master>/bootstrap/<token> | sudo sh
set -eu
MASTER_HOST=${q(v.host)}
TOKEN=${q(v.token)}
CA_SHA256=${q(v.caSha256)}
PREFIX=/usr/local/lib/vibemachine
CONF=/etc/vibemachine
UNIT=/etc/systemd/system/vibem-probe.service

say() { printf 'vibemachine: %s\\n' "$*" >&2; }
fail() { say "$*"; exit 1; }

[ "$(id -u)" = 0 ] || fail 'run it as root: curl -fsSL ... | sudo sh'
[ "$(uname -s)" = Linux ] || fail 'a node runs Linux'
if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
  fail 'this machine does not run systemd; use a full Linux distribution (Debian, Ubuntu, Fedora, Arch, ...)'
fi
[ -r /etc/os-release ] || fail 'unknown distribution (/etc/os-release is missing)'
OS_IDS=$(sed -n 's/^ID\\(_LIKE\\)\\{0,1\\}=//p' /etc/os-release | tr -d '"' | tr '\\n' ' ')
OS_NAME=$(sed -n 's/^PRETTY_NAME=//p' /etc/os-release | tr -d '"')
case " $OS_IDS " in
  *" steamos "*|*" chimeraos "*|*" bazzite "*|*" holoiso "*)
    fail "$OS_NAME is a console/immutable OS; it is not supported as a node" ;;
esac
if [ -e /run/ostree-booted ]; then
  fail "$OS_NAME is an immutable (ostree) system; it is not supported as a node"
fi
case "$(uname -m)" in
  x86_64|amd64) ARCH=amd64 ;;
  aarch64|arm64) ARCH=arm64 ;;
  *) fail "CPU architecture $(uname -m) is not supported (arm64 and amd64 only)" ;;
esac
for tool in curl base64 sha256sum mktemp install gzip; do
  command -v "$tool" >/dev/null 2>&1 || fail "$tool is needed"
done
say "$OS_NAME, $ARCH"

TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
curl -fsS --max-time 30 "http://$MASTER_HOST/bootstrap/ca.pem" -o "$TMP/ca.pem" \\
  || fail "cannot reach the master at http://$MASTER_HOST"
GOT=$(sed '/-----/d' "$TMP/ca.pem" | tr -d '\\r\\n ' | base64 -d 2>/dev/null | sha256sum | cut -d' ' -f1)
[ "$GOT" = "$CA_SHA256" ] || fail "the master's CA does not match this line (expected sha256:$CA_SHA256, got sha256:$GOT); someone may be in between, aborting"
say "master CA verified (sha256:$CA_SHA256)"

curl -fsS --max-time 600 --cacert "$TMP/ca.pem" "https://$MASTER_HOST/bootstrap/$TOKEN/probe/$ARCH" -o "$TMP/vibem-probe.gz" \\
  || fail "cannot download the probe for $ARCH from https://$MASTER_HOST (the address must be in the master's certificate: VIBEM_PUBLIC_HOSTS)"
gzip -dc "$TMP/vibem-probe.gz" > "$TMP/vibem-probe" || fail 'the probe download is damaged'

# A new line replaces an earlier probe on this machine (task VM-176): its identity may be gone on the master.
if [ -f "$CONF/probe.state" ]; then
  systemctl stop vibem-probe.service >/dev/null 2>&1 || true
  rm -f "$CONF/probe.state"
  say "replaced the earlier probe on this machine (its old registration is dropped)"
fi
install -d -m 0755 "$PREFIX"
install -m 0755 "$TMP/vibem-probe" "$PREFIX/vibem-probe"
install -d -m 0700 "$CONF"
install -m 0644 "$TMP/ca.pem" "$CONF/ca.pem"
umask 077
cat > "$CONF/probe.env" <<EOF
VIBEM_MASTER=https://$MASTER_HOST
VIBEM_PROVISION_TOKEN=$TOKEN
VIBEM_CA_FILE=$CONF/ca.pem
EOF
umask 022
cat > "$UNIT" <<'EOF'
[Unit]
Description=VibeMachine provisioning probe
After=network-online.target
Wants=network-online.target

[Service]
EnvironmentFile=/etc/vibemachine/probe.env
ExecStart=/usr/local/lib/vibemachine/vibem-probe
Restart=on-failure
RestartSec=5
# 78: its token is used or expired and it was never registered — run a new bootstrap line.
RestartPreventExitStatus=78

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable vibem-probe.service >/dev/null 2>&1
systemctl restart vibem-probe.service
say "the probe is running; continue in VibeMachine (Nodes > Add node)"
`;
}
