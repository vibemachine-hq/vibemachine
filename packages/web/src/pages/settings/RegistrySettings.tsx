/**
 * Settings › Registry and Project › Settings › Registry (task VM-206, design docs/design/proposals/VM-248, SPEC
 * §17.40): the `registry.*` keys as `SettingField` rows (the Kind switcher is a `Segmented` as wide as its options;
 * provenance, Reset and the shared Save bar as everywhere), the token as an inline `SecretField`, "What a registry
 * adds" while the kind is none, and Test: login → push → pull of a tiny image through a node, with its result.
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import type { Node, NodeImagesStatus, RegistryTestResult } from '@vibem/shared';
import { CircleCheck, CircleMinus, CircleX, LoaderCircle, PlugZap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import type { ConfigRow } from '../../ui/config.js';
import { ConfigTable, type ConfigEditing } from '../../ui/ConfigEditor.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Pill, type Tone } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { NODE_IMAGES_KEY } from './NodeImagesCard.js';
import { SecretSetting } from './NotificationsSettings.js';

const KIND_HINT: Record<string, string> = {
  builtin:
    "VibeMachine's own registry, served by the master on its port over TLS with its internal CA: nothing to set up, and no machine needs insecure-registries.",
  none: "Each node keeps the images it builds in its own Docker store (today's behaviour).",
  gitea: 'The container registry of a Gitea git provider (Gitea Packages): the bundled one or your own.',
  external: 'Any OCI registry: GHCR, Docker Hub, Harbor, a self-hosted registry…',
};

/** The keys shown for each kind (the token is its own row). */
const KEYS: Record<string, readonly string[]> = {
  builtin: ['registry.kind', 'registry.url', 'registry.namespace'],
  none: ['registry.kind'],
  gitea: ['registry.kind', 'registry.provider', 'registry.namespace', 'registry.username'],
  external: ['registry.kind', 'registry.url', 'registry.namespace', 'registry.username'],
};

export const VERDICT: Record<RegistryTestResult['verdict'], { label: string; tone: Tone; note: string }> = {
  ok: { label: 'ok', tone: 'green', note: 'the registry works for this node' },
  login_failed: { label: 'login failed', tone: 'red', note: 'nothing was pushed' },
  push_denied: { label: 'push denied', tone: 'red', note: 'login works, writing does not' },
  unreachable: { label: 'unreachable', tone: 'red', note: 'nothing was sent' },
  insecure_registry: { label: 'plain HTTP refused', tone: 'red', note: 'Docker refuses an HTTP registry by default' },
  failed: { label: 'failed', tone: 'red', note: 'see the failing step' },
};

/** A one-line fix for a failed step (shown under its message). */
function fixFor(r: RegistryTestResult): string | null {
  switch (r.verdict) {
    case 'login_failed':
      return 'Paste a new token, or check that it is not expired or revoked and that the username matches it.';
    case 'push_denied':
      return `Give the token write access to packages (Gitea: write:package), or use a namespace ${r.username} may write to.`;
    case 'unreachable':
      return `Check the URL and that ${r.node_name} can reach ${r.registry} (DNS, firewall, VPN, TLS).`;
    case 'insecure_registry':
      return HTTP_HINT(r.registry);
    default:
      return null;
  }
}

/** A plain-HTTP registry (task VM-291): every Docker daemon that logs in, pushes or pulls must be told to trust it. */
export const HTTP_HINT = (host: string) =>
  `Serve the registry over HTTPS, or add "${host}" to "insecure-registries" in /etc/docker/daemon.json on every machine ` +
  'that pushes or pulls (the nodes and machines being added), then restart Docker there.';

/** The registry host of an http:// URL, else null. */
export function httpRegistryHost(url: unknown): string | null {
  if (typeof url !== 'string' || !/^http:\/\//i.test(url.trim())) return null;
  try {
    return new URL(url.trim()).host;
  } catch {
    return null;
  }
}

const secs = (ms: number | null) => (ms === null ? '' : `${(ms / 1000).toFixed(1)} s`);

export function RegistrySettings({
  rows,
  editing,
  layer,
  project,
  inheritHref,
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  /** Project id (project page): the test uses the project's effective setting. */
  project?: string;
  inheritHref?: ((path: string) => string) | undefined;
}) {
  const staged = editing.pending.get('registry.kind');
  const stored = rows.find((r) => r.path === 'registry.kind');
  const kind = String(
    staged?.kind === 'set' ? staged.value : staged?.kind === 'reset' ? stored?.overridden.at(-1)?.value : stored?.value,
  );
  const shown = (KEYS[kind] ?? KEYS.none!)
    .map((p) => rows.find((r) => r.path === p))
    .filter((r): r is ConfigRow => !!r);
  const dirty = [...editing.pending.keys()].some((p) => p.startsWith('registry.'));
  const secretRow = rows.find((r) => r.path === 'registry.secret');
  const urlRow = rows.find((r) => r.path === 'registry.url');
  const stagedUrl = editing.pending.get('registry.url');
  const httpHost = httpRegistryHost(stagedUrl?.kind === 'set' ? stagedUrl.value : urlRow?.value);
  return (
    <Card>
      <CardHeader title="Container registry" right={<Pill tone="tx3">owner-only</Pill>} />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        {layer === 'project'
          ? "Where this project's images live. Override the platform registry to send them elsewhere; the node image always stays in the platform registry."
          : 'Where built images live: project run images, environment-deploy images and the node image per architecture.'}
      </p>
      <ConfigTable
        rows={shown}
        allRows={rows}
        layer={layer}
        pending={editing.pending}
        selected={editing.selected}
        onSelect={editing.select}
        explainInline
        onEdit={editing.edit}
        onUndo={editing.undo}
        errors={editing.fieldErrors}
        saving={editing.saving}
        hints={{ 'registry.kind': KIND_HINT[kind] }}
        inheritHref={inheritHref}
      />
      {kind === 'external' && httpHost ? (
        <p
          role="note"
          data-testid="registry-http-note"
          className="border-t border-bd px-4 py-2 text-[12px] text-yellow"
        >
          <span className="font-semibold">Plain HTTP:</span> {HTTP_HINT(httpHost)}
        </p>
      ) : null}
      {kind === 'none' ? (
        <WhatItAdds />
      ) : kind === 'builtin' ? (
        <>
          <BuiltinInfo />
          <RegistryTest project={project} dirty={dirty} />
        </>
      ) : (
        <>
          <div className="border-t border-bd px-4 py-2.5 text-[13px]">
            <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2">
              <span className="text-tx">Registry token</span>
              <span className="font-mono text-[11px] text-tx3">registry.secret</span>
              {secretRow && layer === 'project' && secretRow.source === 'project' ? (
                <span className="text-[11px] text-blue">overridden here</span>
              ) : null}
            </div>
            <div className="max-w-[370px] text-[12px] text-tx2">
              <SecretSetting
                rows={rows}
                editing={editing}
                path="registry.secret"
                label={kind === 'gitea' ? 'Token with package read/write' : 'Password or token'}
                placeholder="Paste the token (packages read/write)"
              />
            </div>
            <p className="mt-1.5 max-w-[62ch] text-[12px] text-tx3">
              {kind === 'gitea'
                ? "Empty: the git provider's own token. A token with the scopes read:package and write:package is enough. "
                : 'For GHCR a token with write:packages; for Docker Hub an access token. '}
              Nodes get it only for a login, never inside a run.
            </p>
          </div>
          {layer === 'global' ? (
            <div className="border-t border-bd px-4 py-2.5 text-[13px]">
              <div className="mb-1.5 flex flex-wrap items-baseline gap-x-2">
                <span className="text-tx">Pull token for joining machines</span>
                <span className="font-mono text-[11px] text-tx3">registry.pull_secret</span>
              </div>
              <div className="max-w-[370px] text-[12px] text-tx2">
                <SecretSetting
                  rows={rows}
                  editing={editing}
                  path="registry.pull_secret"
                  label="Read-only token"
                  placeholder="Paste a read-only token (optional)"
                />
              </div>
              <p className="mt-1.5 max-w-[62ch] text-[12px] text-tx3">
                Machines that join pull the node image of their architecture with it; empty = an anonymous pull (public
                packages). The token above never leaves the master for a join.
              </p>
            </div>
          ) : null}
          <RegistryTest project={project} dirty={dirty} />
        </>
      )}
    </Card>
  );
}

/** The built-in registry (task VM-292): its address and how machines trust it; no credentials to manage. */
function BuiltinInfo() {
  const images = useQuery({
    queryKey: NODE_IMAGES_KEY,
    queryFn: () => api.ops.getNodeImages({}) as Promise<NodeImagesStatus>,
  });
  const repo = images.data?.repository ?? null;
  const address = repo ? repo.split('/')[0]! : null;
  return (
    <div className="border-t border-bd px-4 py-2.5 text-[13px]" data-testid="registry-builtin">
      <div className="mb-1 flex flex-wrap items-baseline gap-x-2">
        <span className="text-tx">Address</span>
        {address ? (
          <span className="font-mono text-[12px] break-all text-tx2">{address}</span>
        ) : images.data && !images.data.configured ? (
          <span className="text-[12px] text-red">{images.data.message}</span>
        ) : (
          <span className="text-[12px] text-tx3">…</span>
        )}
      </div>
      <p className="max-w-[72ch] text-[12px] text-tx3">
        The master serves the registry itself (no extra container). Machines that join and the nodes put the master's CA
        into <span className="font-mono">/etc/docker/certs.d/&lt;address&gt;/ca.crt</span> — no daemon.json change, no
        Docker restart. Nodes and joining machines get short-lived tokens from the master; there is no token to paste.
        Images do not move when you switch kinds: build the node image again for the new registry.
      </p>
    </div>
  );
}

function WhatItAdds() {
  return (
    <div className="mx-4 mt-1 mb-3.5 rounded-md border border-bd bg-s2 px-3.5 py-3 text-[13px]">
      <h3 className="mb-1.5 text-[13px] font-semibold">What a registry adds</h3>
      <ul className="list-disc space-y-1 pl-4.5 text-tx2">
        <li>A node pulls a project's run image that another node built, instead of building it again.</li>
        <li>
          Machines of another architecture can join: the <span className="font-mono">vibemachine</span> node image for
          amd64 / arm64 lives there.
        </li>
        <li>Environment deploys pull the exact image that was tested; images survive a node reinstall.</li>
      </ul>
      <p className="mt-2 text-[12px] text-tx3">
        Without one nothing changes: every node builds and keeps its own images. The built-in registry needs no setup —
        choose builtin; a Gitea git provider has a registry too — choose gitea to use it.
      </p>
    </div>
  );
}

/** Test: node select, the three steps and the verdict (DESIGN `DnsCheckResult` rows). */
function RegistryTest({ project, dirty }: { project?: string | undefined; dirty: boolean }) {
  const nodes = useQuery({
    queryKey: ['nodes', 'list'],
    queryFn: async () => (await api.ops.listNodes({ query: { limit: 100 } })).items as Node[],
  });
  const [node, setNode] = useState('');
  const test = useMutation({
    mutationFn: () =>
      api.ops.testRegistry({
        body: { ...(project ? { project } : {}), ...(node ? { node } : {}) },
      }) as Promise<RegistryTestResult>,
  });
  const online = (nodes.data ?? []).filter((n) => n.status !== 'unreachable');
  const r = test.data;
  return (
    <div className="flex flex-col gap-2.5 border-t border-bd px-4 py-3" data-testid="registry-test">
      <div className="flex flex-wrap items-center gap-2">
        <Button disabled={test.isPending || dirty} onClick={() => test.mutate()}>
          {test.isPending ? (
            <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
          ) : (
            <PlugZap size={14} aria-hidden="true" />
          )}
          {test.isPending ? 'Testing…' : 'Test'}
        </Button>
        <span className="text-[12px] text-tx3">through</span>
        <select
          aria-label="Node to test through"
          className="h-8 rounded-md border border-bd bg-s1 px-2 text-[13px] text-tx max-md:h-11"
          value={node}
          onChange={(e) => setNode(e.target.value)}
        >
          <option value="">any connected node</option>
          {online.map((n) => (
            <option key={n.id} value={n.name}>
              {`${n.name} · ${n.arch}`}
            </option>
          ))}
        </select>
        <span className="text-[12px] text-tx3 max-md:hidden">
          {dirty ? 'Save first: the test uses the saved setting.' : 'logs in, pushes and pulls a 1-byte test image'}
        </span>
      </div>
      {dirty ? (
        <span className="text-[12px] text-tx3 md:hidden">Save first: the test uses the saved setting.</span>
      ) : null}
      {test.isPending ? (
        <Steps>
          <Step state="run" name="Login" msg="Logging in, then push and pull…" />
        </Steps>
      ) : test.error ? (
        <p className="text-[12px] text-red" role="alert">
          {refusal(test.error)}
        </p>
      ) : r ? (
        <>
          <Steps>
            {r.steps.map((s) => (
              <Step
                key={s.step}
                state={s.status === 'ok' ? 'ok' : s.status === 'failed' ? 'bad' : 'skip'}
                name={s.step[0]!.toUpperCase() + s.step.slice(1)}
                msg={
                  s.status === 'ok'
                    ? s.step === 'login'
                      ? `Logged in to ${r.registry} as ${r.username}`
                      : s.step === 'push'
                        ? `Pushed ${r.image}`
                        : `Pulled it back on ${r.node_name}`
                    : s.status === 'skipped'
                      ? 'Skipped'
                      : (s.error ?? 'failed')
                }
                fix={s.status === 'failed' ? fixFor(r) : null}
                ms={secs(s.ms)}
              />
            ))}
          </Steps>
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-tx3">
            <Pill tone={VERDICT[r.verdict].tone}>{VERDICT[r.verdict].label}</Pill>
            <span title={fullTime(r.at)}>
              {`${secs(r.ms)} · ${ago(r.at)} · ${r.node_name} · ${r.source} setting · ${VERDICT[r.verdict].note}`}
            </span>
          </div>
        </>
      ) : null}
    </div>
  );
}

/** The API's 409 reasons in words. */
function refusal(err: unknown): string {
  const reason = err instanceof ApiError ? (err.details as { reason?: string } | undefined)?.reason : undefined;
  if (reason === 'credentials_missing') return `Credentials missing: ${errorMessage(err)}`;
  if (reason === 'not_configured') return 'No registry is configured.';
  return errorMessage(err);
}

function Steps({ children }: { children: ReactNode }) {
  return <ul className="max-w-[720px] divide-y divide-bd rounded-md border border-bd">{children}</ul>;
}

function Step({
  state,
  name,
  msg,
  fix = null,
  ms = '',
}: {
  state: 'ok' | 'bad' | 'run' | 'skip';
  name: string;
  msg: string;
  fix?: string | null;
  ms?: string;
}) {
  const icon =
    state === 'ok' ? (
      <CircleCheck size={14} className="text-green" aria-label="ok" />
    ) : state === 'bad' ? (
      <CircleX size={14} className="text-red" aria-label="failed" />
    ) : state === 'run' ? (
      <LoaderCircle size={14} className="animate-spin text-blue" aria-label="running" />
    ) : (
      <CircleMinus size={14} className="text-tx3" aria-label="skipped" />
    );
  return (
    <li
      className={`grid grid-cols-[18px_64px_minmax(0,1fr)_auto] items-start gap-2 px-3 py-1.5 text-[12px] max-md:grid-cols-[18px_minmax(0,1fr)] ${state === 'skip' ? 'opacity-65' : ''}`}
    >
      <span className="mt-0.5">{icon}</span>
      <span className="font-semibold text-tx">{name}</span>
      <span className="min-w-0 break-words text-tx2 max-md:col-start-2">
        {msg}
        {fix ? <span className="mt-0.5 block text-tx3">{fix}</span> : null}
      </span>
      <span className="font-mono text-[11px] whitespace-nowrap text-tx3 max-md:col-start-2">{ms}</span>
    </li>
  );
}
