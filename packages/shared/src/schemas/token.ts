import { z } from 'zod';
import { LINE_CONTROL_CHARS, Timestamp, Ulid, TEXT_LIMITS, Version } from './common.js';
import { named } from './registry.js';

/**
 * Token scopes (SPEC §12): `owner`, `controller:<project>|controller:global`, `run:<id>`, `node:<id>`, and `join`
 * (single-use node join token, only valid for `POST /nodes/join`).
 */
export const TOKEN_SCOPE_PATTERN = /^(?:owner|join|controller:global|controller:[^\s:]+|run:[^\s:]+|node:[^\s:]+)$/;
export const TokenScope = named(
  'TokenScope',
  z.string().regex(TOKEN_SCOPE_PATTERN),
  'owner | controller:<project> | controller:global | run:<id> | node:<id> | join',
);
export type TokenScope = z.infer<typeof TokenScope>;

/** A token scope split into its kind and subject. `controller` with `project: null` is the global controller. */
export type ParsedTokenScope =
  | { kind: 'owner' }
  | { kind: 'join' }
  | { kind: 'controller'; project: string | null }
  | { kind: 'run'; run: string }
  | { kind: 'node'; node: string };

/** Parses a scope string; undefined when it does not match `TOKEN_SCOPE_PATTERN`. */
export function parseTokenScope(scope: string): ParsedTokenScope | undefined {
  if (!TOKEN_SCOPE_PATTERN.test(scope)) return undefined;
  if (scope === 'owner' || scope === 'join') return { kind: scope };
  const [kind, subject] = scope.split(':') as [string, string];
  if (kind === 'controller') return { kind, project: subject === 'global' ? null : subject };
  if (kind === 'run') return { kind, run: subject };
  return { kind: 'node', node: subject };
}

/** Prefix of every API token secret, so secrets are recognisable (redaction, secret scanners). */
export const TOKEN_SECRET_PREFIX = 'vbm_';

/** SPEC §4.11 `api_tokens` (the hash is never exposed). */
export const ApiToken = named(
  'ApiToken',
  z.object({
    id: Ulid,
    version: Version,
    name: z.string(),
    scope: TokenScope,
    expires_at: Timestamp.nullable(),
    created_at: Timestamp,
    last_used_at: Timestamp.nullable(),
  }),
  'API token metadata',
);
export type ApiToken = z.infer<typeof ApiToken>;

/** `POST /tokens` */
export const ApiTokenCreate = named(
  'ApiTokenCreate',
  z.object({
    name: z
      .string()
      .trim()
      .max(TEXT_LIMITS.name)
      .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' })
      .optional(),
    scope: TokenScope,
    expires_at: Timestamp.nullable().optional(),
  }),
);
export type ApiTokenCreate = z.input<typeof ApiTokenCreate>;

/** `PATCH /tokens/:id` (task VM-105): the display name only; the secret and scope never change. */
export const ApiTokenPatch = named(
  'ApiTokenPatch',
  z.strictObject({
    name: z
      .string()
      .trim()
      .max(TEXT_LIMITS.name)
      .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' }),
  }),
);
export type ApiTokenPatch = z.input<typeof ApiTokenPatch>;

/** Response of `POST /tokens`: the plaintext secret is returned exactly once. */
export const ApiTokenCreated = named(
  'ApiTokenCreated',
  z.object({
    token: ApiToken,
    secret: z.string(),
  }),
);
export type ApiTokenCreated = z.infer<typeof ApiTokenCreated>;

/**
 * `POST /nodes/tokens` (task 260): the join token plus the fingerprint of the master's internal CA (`sha256:<hex>`),
 * which `vibem-node join --ca-sha256` pins; null when the master serves no TLS.
 */
export const NodeJoinTokenCreated = named(
  'NodeJoinTokenCreated',
  ApiTokenCreated.extend({
    ca_fingerprint: z.string().nullable(),
    /**
     * The address a new machine joins by (task VM-408, picked like the bootstrap line of task VM-201): the request's
     * own unless that is loopback (an SSH tunnel), then VIBEM_RUN_MASTER_URL, VIBEM_PUBLIC_HOSTS or a certificate
     * address; `https:` when the master serves TLS. Absent on masters before VM-408.
     */
    master_url: z.string().optional(),
    /** Why the owner should check `master_url` (it is not the address they reached the master by), else null. */
    master_url_warning: z.string().nullable().optional(),
    /**
     * The published release the master runs (VM-1333: the tag of `ghcr.io/vibemachine-hq/vibemachine:<tag>`), which
     * the one-line node install pins (`nodeInstallCommand`); null when the master runs a local build (the node
     * then builds from a checkout). Absent on older masters.
     */
    release_tag: z.string().nullable().optional(),
  }),
);
export type NodeJoinTokenCreated = z.infer<typeof NodeJoinTokenCreated>;

/** `POST /nodes/provision-tokens` (SPEC §17.36, task 420): a one-time token for the autonomous bootstrap line. */
export const ProvisionTokenCreate = named(
  'ProvisionTokenCreate',
  z.object({
    /** What the owner calls the machine (shown while provisioning). */
    name: z
      .string()
      .trim()
      .max(TEXT_LIMITS.name)
      .refine((s) => !LINE_CONTROL_CHARS.test(s), { message: 'Must not contain control characters' })
      .optional(),
    /** Lifetime in seconds (default and at most 1 h). */
    expires_in_s: z.int().min(60).max(3600).optional(),
  }),
);
export type ProvisionTokenCreate = z.input<typeof ProvisionTokenCreate>;

/**
 * The token (shown once), the CA fingerprint the script checks, and the bootstrap path: the owner runs
 * `curl -fsSL http://<master><bootstrap_path> | sudo sh` on the new machine.
 */
export const ProvisionTokenCreated = named(
  'ProvisionTokenCreated',
  z.object({
    id: Ulid,
    name: z.string(),
    token: z.string(),
    expires_at: Timestamp,
    ca_fingerprint: z.string(),
    bootstrap_path: z.string(),
    /**
     * Host names and IP addresses in the master's certificate (task VM-81): the bootstrap line only works with one of
     * them (the script downloads the probe over https). The UI warns when the address it shows is not listed.
     */
    cert_hosts: z.array(z.string()),
    /**
     * The whole bootstrap URL on the best address the master knows (task VM-201): the request's host unless that is
     * loopback, else `VIBEM_RUN_MASTER_URL`, `VIBEM_PUBLIC_HOSTS` or a certificate address. Older masters: absent.
     */
    bootstrap_url: z.string().optional(),
    /** Why the owner should check that address (it is not the one they reached the master by); null = none. */
    bootstrap_warning: z.string().nullable().optional(),
  }),
);
export type ProvisionTokenCreated = z.infer<typeof ProvisionTokenCreated>;

/**
 * A join or provisioning token the global controller created (task VM-437): the answer carries no value; the token and
 * its line are in an owner-only inbox item (`inbox_item_id`, `GET /inbox/:id/secret`), which the owner copies from.
 */
export const TokenSentToInbox = named(
  'TokenSentToInbox',
  z.object({
    /** The join token's API token id, or the provisioning token's id. */
    id: Ulid,
    name: z.string(),
    expires_at: Timestamp.nullable(),
    inbox_item_id: Ulid,
    sent_to: z.literal('owner_inbox'),
  }),
);
export type TokenSentToInbox = z.infer<typeof TokenSentToInbox>;

/** `POST /nodes/tokens`: the token for the owner, a reference to the owner's inbox item for the global controller. */
export const NodeJoinTokenResult = named('NodeJoinTokenResult', z.union([NodeJoinTokenCreated, TokenSentToInbox]));
export type NodeJoinTokenResult = z.infer<typeof NodeJoinTokenResult>;

/** `POST /nodes/provision-tokens`: like `NodeJoinTokenResult`. */
export const ProvisionTokenResult = named('ProvisionTokenResult', z.union([ProvisionTokenCreated, TokenSentToInbox]));
export type ProvisionTokenResult = z.infer<typeof ProvisionTokenResult>;

/** Whether a token answer went to the owner's inbox (task VM-437) instead of carrying the value. */
export function sentToInbox(value: object): value is TokenSentToInbox {
  return (value as { sent_to?: unknown }).sent_to === 'owner_inbox';
}

/** `GET /nodes/ca` (public, task 260): the internal CA certificate nodes pin. */
export const NodeCa = named('NodeCa', z.object({ pem: z.string(), fingerprint: z.string() }));
export type NodeCa = z.infer<typeof NodeCa>;
