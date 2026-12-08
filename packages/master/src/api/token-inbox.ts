/**
 * Join and provisioning tokens the global controller creates (task VM-437, SPEC §10 "Global controller standing
 * rights"): the token is a credential, so the controller's answer carries only a reference; the value and its line go
 * to an owner-only inbox item (`GET /inbox/:id/secret`), which the owner copies from. The owner's own calls are
 * unchanged.
 */
import {
  nodeInstallCommand,
  type InboxSecretEntry,
  type NodeJoinTokenCreated,
  type ProvisionTokenCreated,
  type TokenSentToInbox,
} from '@vibem/shared';
import type { Principal } from '../auth/routes.js';
import { HttpError } from '../errors.js';
import type { InboxService } from '../inbox/service.js';

/**
 * Whether this caller gets the token through the owner's inbox (a controller: only the global one passes the scope).
 * Throws 503 when the master has no inbox — call it before creating the token, so none is created for nobody.
 */
export function viaOwnerInbox(principal: Principal | null | undefined, inbox: InboxService | undefined): boolean {
  if (principal?.grant.kind !== 'controller') return false;
  need(inbox);
  return true;
}

/** The join token's lines (like `vibem nodes token create` prints them). */
export function joinTokenEntries(created: NodeJoinTokenCreated, master: string): InboxSecretEntry[] {
  const pin = created.ca_fingerprint;
  return [
    { label: 'Join token', value: created.secret },
    {
      label: 'On the node',
      value: `vibem-node join --master ${master} --token ${created.secret}` + (pin ? ` --ca-sha256 ${pin}` : ''),
    },
    ...(created.release_tag
      ? [
          {
            label: 'Or with Docker (one line, the master’s release)',
            value: nodeInstallCommand({
              release_tag: created.release_tag,
              master,
              token: created.secret,
              ca_fingerprint: pin,
            }),
          },
        ]
      : []),
    {
      label: 'Or with Docker (from a checkout of the repo)',
      value:
        `VIBEM_MASTER_URL=${master} VIBEM_JOIN_TOKEN=${created.secret}` +
        (pin ? ` VIBEM_JOIN_CA_SHA256=${pin}` : '') +
        ' docker compose -p vibem-node --profile node up -d --build',
    },
  ];
}

/** Files the join token in the owner's inbox and answers without it. */
export function sendJoinTokenToInbox(
  inbox: InboxService | undefined,
  created: NodeJoinTokenCreated & { master_url: string },
  actor: string,
): TokenSentToInbox {
  const { token } = created;
  const item = need(inbox).raiseSecret({
    title: `Node join token "${token.name}" for you`.slice(0, 200),
    context: [
      `The ${actor === 'controller:global' ? 'global controller' : actor} created a single-use node join token ` +
        `("${token.name}", expires ${token.expires_at ?? 'never'}). Copy the join line from "Only for you" in ` +
        'this item and run it on the new node; only you can see it.',
      ...(created.master_url_warning ? [`Note: ${created.master_url_warning}`] : []),
    ].join('\n\n'),
    entries: joinTokenEntries(created, created.master_url),
    actor,
    expiresAt: token.expires_at,
  });
  return {
    id: token.id,
    name: token.name,
    expires_at: token.expires_at,
    inbox_item_id: item.id,
    sent_to: 'owner_inbox',
  };
}

/** Files the provisioning bootstrap line in the owner's inbox and answers without it. */
export function sendProvisionTokenToInbox(
  inbox: InboxService | undefined,
  created: ProvisionTokenCreated,
  actor: string,
): TokenSentToInbox {
  const url = created.bootstrap_url ?? created.bootstrap_path;
  const item = need(inbox).raiseSecret({
    title: `Bootstrap line for "${created.name}" for you`.slice(0, 200),
    context: [
      `The ${actor === 'controller:global' ? 'global controller' : actor} created a one-time provisioning token ` +
        `("${created.name}", expires ${created.expires_at}). Copy the line from "Only for you" in this item and run it on the new machine (Linux with ` +
        `systemd, arm64/amd64); it checks the master CA ${created.ca_fingerprint} and installs the provisioning ` +
        'probe. Only you can see it.',
      ...(created.bootstrap_warning ? [`Note: ${created.bootstrap_warning}`] : []),
    ].join('\n\n'),
    entries: [{ label: 'On the new machine', value: `curl -fsSL ${url} | sudo sh` }],
    actor,
    expiresAt: created.expires_at,
  });
  return {
    id: created.id,
    name: created.name,
    expires_at: created.expires_at,
    inbox_item_id: item.id,
    sent_to: 'owner_inbox',
  };
}

function need(inbox: InboxService | undefined): InboxService {
  // Without an inbox there is no safe way to hand the value over.
  if (!inbox) throw new HttpError(503, 'unavailable', 'the inbox is not available on this master');
  return inbox;
}
