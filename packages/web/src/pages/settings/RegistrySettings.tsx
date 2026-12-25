/**
 * Settings › Registry (Integrations › Registry) and Project › Settings › Registry (task VM-206, design
 * docs/design/proposals/VM-248, SPEC §17.40; Settings v2 VM-1695): the `registry` role picks the integration row images
 * go to — the built-in registry, a Gitea's Packages, any OCI registry row, or none — staged into the page's Save bar
 * like every setting. The row holds the address, namespace and credentials (edited on Integrations › Registry; the
 * built-in registry's address and namespace here). "What a registry adds" while none is picked, and Test: login → push
 * → pull of a tiny image through a node, with its result.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  registryNamespaceField,
  settingField,
  type Integration,
  type Node,
  type RegistryTestResult,
  type RegistryUsage,
} from '@vibem/shared';
import { CircleCheck, CircleMinus, CircleX, LoaderCircle, PlugZap } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { api, ApiError, errorMessage } from '../../lib/api.js';
import type { ConfigRow } from '../../ui/config.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import { ago, fullTime } from '../../ui/format.js';
import { Card, CardHeader, Pill, type Tone } from '../../ui/kit.js';
import { ChangedBadge, PROVENANCE_WORD, sourceTitle } from '../../ui/Provenance.js';
import { Button } from '../controls.js';
import { candidates, stagesOverride } from '../integrations/ProjectRoles.js';
import { INTEGRATIONS_KEY, useIntegrations } from '../integrations/query.js';
import { providerLabel } from '../integrations/model.js';
import { configValue } from './GeneralSettings.js';
import { REGISTRY_USAGE_KEY } from './RegistryUsageCard.js';
import { useHoldReload } from '../../lib/update.js';

/** The role this card sets. */
export const REGISTRY_ROLE = 'integrations.roles.registry';

/** What kind of registry a row is (the registry service's mapping, VM-1694): builtin, gitea, external; none = no row. */
export type RegistryKindOf = 'builtin' | 'none' | 'gitea' | 'external';

export function registryKindOf(i: Pick<Integration, 'provider'> | null | undefined): RegistryKindOf {
  if (!i) return 'none';
  if (i.provider === 'vibemachine') return 'builtin';
  return i.provider === 'gitea' ? 'gitea' : 'external';
}

/** The host of a URL without `www.`, null for none or a broken one. */
function hostOf(url: string | null): string | null {
  try {
    return url ? new URL(url).hostname.toLowerCase().replace(/^www\./, '') : null;
  } catch {
    return null;
  }
}

/**
 * Where the images of a row go, as the registry service maps it (`registry/of-row.ts`): GHCR and Docker Hub rows store
 * no URL, a GitHub's or GitLab's is not its registry's (VM-2885). Null = no address known.
 */
export function registryUrlOf(i: Pick<Integration, 'provider' | 'url' | 'settings'>): string | null {
  switch (i.provider) {
    case 'ghcr':
      return 'https://ghcr.io';
    case 'github':
      return !i.url || hostOf(i.url) === 'github.com' ? 'https://ghcr.io' : null;
    case 'dockerhub':
      return 'https://docker.io';
    case 'gitlab': {
      const own = i.settings.registry_url;
      if (typeof own === 'string' && own.trim()) return own.trim();
      return !i.url || hostOf(i.url) === 'gitlab.com' ? 'https://registry.gitlab.com' : null;
    }
    default:
      return i.url;
  }
}

/**
 * Where the images of a row go under, by the registry service's rules (`registry/of-row.ts`, VM-2970). Null = nothing
 * names it, and the master refuses the row; a git provider's Gitea has a default of its own.
 */
export function registryNamespaceOf(
  i: Pick<Integration, 'provider' | 'settings' | 'auth' | 'migrated_from'>,
): string | null {
  const s = (key: string) => {
    const v = i.settings[key];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  };
  const path = (v: string | null) => v?.replace(/^\/+|\/+$/g, '').toLowerCase() || null;
  const user = i.auth.username?.trim() || null;
  switch (i.provider) {
    case 'gitlab': {
      const group = path(s('owner'));
      return path(s('registry_namespace')) ?? (group ? `${group}/vibemachine-images` : null);
    }
    case 'ghcr':
    case 'github':
      return (s('owner') ?? s('namespace') ?? user)?.toLowerCase() ?? null;
    case 'dockerhub':
      return (s('namespace') ?? user)?.toLowerCase() ?? null;
    case 'harbor':
      return s('project') ?? s('namespace');
    case 'gitea':
    case 'forgejo': {
      const own = i.provider === 'gitea' && (i.migrated_from?.table === 'git_providers' || s('git_provider'));
      return s('registry_namespace') ?? s('namespace') ?? s('owner') ?? (own ? 'default' : null);
    }
    default:
      return s('namespace');
  }
}

const KIND_HINT: Record<RegistryKindOf, string> = {
  builtin:
    "VibeMachine's own registry, served by the master on its port over TLS with its internal CA: nothing to set up, and no machine needs insecure-registries.",
  none: 'Each node keeps the images it builds in its own Docker store.',
  gitea:
    "The container registry of a Gitea git provider (Gitea Packages): its namespace, login and tokens are set on the Gitea's integration.",
  external:
    'An OCI registry (GHCR, Docker Hub, Harbor, GitLab, a self-hosted one): its URL, namespace, login and tokens are set on its integration.',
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
}: {
  rows: readonly ConfigRow[];
  editing: ConfigEditing;
  layer: 'global' | 'project';
  /** Project id (project page): the role picks among the rows allowed for it, and the test uses its registry. */
  project?: string;
}) {
  const integrations = useIntegrations();
  const all = integrations.data ?? [];
  const row = rows.find((r) => r.path === REGISTRY_ROLE);
  const pending = editing.pending.get(REGISTRY_ROLE);
  const value = configValue(rows, editing, REGISTRY_ROLE);
  const name = typeof value === 'string' && value ? value : null;
  const selected = name ? all.find((i) => i.name === name) : undefined;
  const kind = name ? registryKindOf(selected ?? { provider: name === 'builtin' ? 'vibemachine' : '' }) : 'none';
  const options = candidates({ kind: 'registry' }, all, project ?? '').filter(
    (n) => project || all.find((i) => i.name === n)?.allowed_projects.length === 0,
  );
  const shown = [...new Set([...options, ...(name ? [name] : [])])];
  const projectSet = pending ? pending.kind === 'set' : row?.source === 'project';
  const inherited = layer === 'project' && !projectSet;
  const pick = (v: string) => {
    if (v === '__default') {
      if (pending) editing.undo(REGISTRY_ROLE);
      if (row?.source === 'project') editing.edit(REGISTRY_ROLE, { kind: 'reset' });
      return;
    }
    const next = v === '__none' ? null : v;
    if (layer === 'project' ? stagesOverride(row, next) : JSON.stringify(row?.value ?? null) !== JSON.stringify(next))
      editing.edit(REGISTRY_ROLE, { kind: 'set', value: next });
    else editing.undo(REGISTRY_ROLE);
  };
  const httpHost = kind === 'external' ? httpRegistryHost(selected && registryUrlOf(selected)) : null;
  const source = pending ? null : (row?.source ?? 'default');
  return (
    <Card>
      <CardHeader title="Container registry" right={<Pill tone="tx3">owner-only</Pill>} />
      <p className="border-b border-bd px-4 py-2 text-[12px] text-tx2">
        <span className="block max-w-[72ch]">
          {layer === 'project'
            ? "Where this project's images live. Pick another registry to send them elsewhere."
            : "Where built images live: project run images and images that pipelines build and deploy; VibeMachine's own images come from GHCR."}
        </span>
      </p>
      <div className="flex flex-col gap-2 px-4 py-3" data-setting={REGISTRY_ROLE}>
        <label className="flex min-w-0 flex-col gap-1.5 md:flex-row md:items-center md:gap-3">
          <span className="text-[13px] font-[650] md:w-40 md:shrink-0">Registry</span>
          <select
            aria-label="Container registry"
            data-testid="registry-role"
            title={source ? sourceTitle(source) : undefined}
            className="h-9 w-full max-w-sm min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx max-md:h-11"
            value={inherited ? '__default' : name === null ? '__none' : name}
            disabled={editing.saving}
            onChange={(e) => pick(e.target.value)}
          >
            {layer === 'project' ? (
              <option value="__default">{`Use the default (${inheritedName(row) ?? 'none'})`}</option>
            ) : null}
            {shown.map((n) => {
              const i = all.find((x) => x.name === n);
              return (
                <option key={n} value={n}>
                  {i ? `${n} · ${i.provider === 'vibemachine' ? 'built-in' : providerLabel(i.provider)}` : n}
                </option>
              );
            })}
            <option value="__none">none: each node keeps its images</option>
          </select>
          <span className="flex flex-wrap items-center gap-1.5">
            {source ? <ChangedBadge source={source} /> : null}
            {pending ? <Pill tone="yellow">unsaved</Pill> : null}
          </span>
        </label>
        <p className="max-w-[72ch] text-[12px] text-tx3">{KIND_HINT[kind]}</p>
        {name && integrations.data && !selected ? (
          <p className="text-[12px] text-yellow" role="note">
            {`No integration is named ${name}: pick a registry, or add it on Integrations › Registry.`}
          </p>
        ) : null}
        {selected && kind !== 'builtin' ? <RowSummary i={selected} /> : null}
      </div>
      {httpHost ? (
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
      ) : (
        <>
          {kind === 'builtin' ? (
            <BuiltinInfo row={layer === 'global' && selected?.source === 'builtin' ? selected : undefined} />
          ) : null}
          <RegistryTest project={project} dirty={!!pending} />
        </>
      )}
    </Card>
  );
}

/** The value a project inherits: the layer below its own (the global default or the platform's). */
function inheritedName(row: ConfigRow | undefined): string | null {
  const below = row?.source === 'project' ? row.overridden[0]?.value : row?.value;
  return typeof below === 'string' && below ? below : null;
}

/** Address, namespace and login of the picked row (read-only here; edited on its integration). */
function RowSummary({ i }: { i: Integration }) {
  const url = registryUrlOf(i);
  const ns = registryNamespaceOf(i);
  const parts: [string, string][] = [
    ['URL', url ?? '—'],
    ['Namespace', ns ?? '—'],
    ['Login', i.auth.username ?? 'from the token'],
  ];
  // What the master refuses the row for, by the names of the dialog's fields (VM-2970).
  const missing = [
    ...(!url && i.provider === 'gitlab' ? [settingField(i.provider, 'registry_url', 'Registry URL').label] : []),
    ...(ns ? [] : [registryNamespaceField(i.provider).label]),
  ];
  return (
    <div className="flex flex-col gap-1 text-[12px]" data-testid="registry-row">
      <dl className="grid max-w-[720px] grid-cols-[96px_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        {parts.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-tx3">{k}</dt>
            <dd className="min-w-0 font-mono break-all text-tx2">{v}</dd>
          </div>
        ))}
      </dl>
      {missing.length ? (
        <p className="max-w-[72ch] text-yellow" role="note" data-testid="registry-row-missing">
          {`${i.name} cannot be the registry yet. Fill in ${missing.map((m) => `“${m}”`).join(' and ')} on its integration first.`}
        </p>
      ) : null}
      <Link to="/integrations/registry" className="text-blue hover:underline">
        {`Edit ${i.name} on Integrations › Registry`}
      </Link>
    </div>
  );
}

/**
 * The built-in registry (task VM-292): its address and how machines trust it; no credentials to manage. On the global
 * card (`row`) the address nodes reach it by and the namespace are edited on the built-in row (VM-1695).
 */
function BuiltinInfo({ row }: { row?: Integration | undefined }) {
  // The address from the usage (VM-1581), the same query as the usage card below.
  const usage = useQuery({
    queryKey: REGISTRY_USAGE_KEY,
    queryFn: () => api.ops.getRegistryUsage({ query: {} }) as Promise<RegistryUsage>,
  });
  const address = usage.data?.address ?? null;
  /** The master knows no address of its own and none is set: said at the field that sets it (VM-2803). */
  const missing = usage.data?.configured === false && usage.data.reason === 'incomplete';
  return (
    <div className="border-t border-bd px-4 py-2.5 text-[13px]" data-testid="registry-builtin">
      {missing && row ? null : (
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-tx">Address</span>
          {address ? (
            <span className="font-mono text-[12px] break-all text-tx2">{address}</span>
          ) : missing ? (
            <span className="text-[12px] text-red">
              {'No address yet. The owner enters it on '}
              <Link to="/integrations/registry" className="text-blue hover:underline">
                Integrations › Registry
              </Link>
              .
            </span>
          ) : usage.data && !usage.data.configured ? (
            <span className="text-[12px] text-red">{usage.data.message}</span>
          ) : (
            <span className="text-[12px] text-tx3">…</span>
          )}
        </div>
      )}
      {row ? <BuiltinEditor row={row} missing={missing} /> : null}
      <details className="mt-2">
        <summary className="cursor-pointer text-[12px] text-tx2 select-none max-md:min-h-11 max-md:content-center">
          How it works
        </summary>
        <p className="mt-1 max-w-[72ch] text-[12px] text-tx3">
          The master serves the registry itself (no extra container). Machines that join and the nodes put the master's
          CA into <span className="font-mono">/etc/docker/certs.d/&lt;address&gt;/ca.crt</span> — no daemon.json change,
          no Docker restart. Nodes get short-lived tokens from the master; there is no token to paste. It holds the
          images projects build; VibeMachine's own images come from GHCR. Images do not move when you pick another
          registry.
        </p>
      </details>
    </div>
  );
}

/** What is typed into a field and the stored value it was typed over; null = not edited, the field shows the stored one. */
export type FieldEdit = { value: string; over: string } | null;

/** The edit after typing `value`: it keeps the stored value it started from. */
export const typed = (edit: FieldEdit, value: string, stored: string): FieldEdit => ({
  value,
  over: edit?.over ?? stored,
});

/** What a field shows, whether saving changes the entry, and whether the entry changed under the edit (VM-2646). */
export function fieldState(edit: FieldEdit, stored: string): { value: string; changed: boolean; newer: boolean } {
  const changed = edit !== null && edit.value.trim() !== stored;
  return { value: edit?.value ?? stored, changed, newer: changed && edit.over !== stored };
}

/** The edit once `sent` is stored: gone, or what was typed since. */
export const afterSave = (edit: FieldEdit, sent: string): FieldEdit =>
  !edit || edit.value === sent ? null : { value: edit.value, over: sent.trim() };

function NewerNote({ stored }: { stored: string }) {
  return (
    <span role="status" className="text-[12px] [overflow-wrap:anywhere] text-yellow">
      {`Changed elsewhere to: ${stored || '(empty)'}`}
    </span>
  );
}

/** The built-in row's registry address (empty = the master URL nodes use) and namespace (empty = vibemachine). */
function BuiltinEditor({ row, missing }: { row: Integration; missing: boolean }) {
  const qc = useQueryClient();
  const ns = typeof row.settings.namespace === 'string' ? row.settings.namespace : '';
  // Fields without an edit follow the entry: a save never puts back a value nobody touched here (VM-2646).
  const [urlEdit, setUrlEdit] = useState<FieldEdit>(null);
  const [nsEdit, setNsEdit] = useState<FieldEdit>(null);
  const url = fieldState(urlEdit, row.url ?? '');
  const namespace = fieldState(nsEdit, ns);
  const save = useMutation({
    mutationFn: (sent: { url: string; namespace: string }) =>
      api.ops.patchIntegration(
        {
          params: { ref: row.id },
          body: {
            url: sent.url.trim() || null,
            settings: sent.namespace.trim() ? { namespace: sent.namespace.trim() } : {},
          },
        },
        { ifVersion: row.version },
      ),
    // After a refusal too: the entry as it is now is loaded, so the fields show it and Save works again.
    onSettled: async (_res, err, sent) => {
      await qc.invalidateQueries({ queryKey: INTEGRATIONS_KEY });
      await qc.invalidateQueries({ queryKey: REGISTRY_USAGE_KEY });
      if (err) return;
      setUrlEdit((e) => afterSave(e, sent.url));
      setNsEdit((e) => afterSave(e, sent.namespace));
    },
  });
  const changed = url.changed || namespace.changed;
  const conflict = save.error instanceof ApiError && save.error.code === 'version_conflict';
  useHoldReload(changed);
  const field = 'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 font-mono text-[13px] text-tx max-md:h-11';
  return (
    <div className="mt-2 flex max-w-[720px] flex-col gap-2" data-testid="registry-builtin-edit">
      <label className="flex min-w-0 flex-col gap-1 md:flex-row md:items-center md:gap-3">
        <span className="text-[12px] text-tx2 md:w-40 md:shrink-0">Address nodes use</span>
        <input
          className={field}
          value={url.value}
          placeholder={missing ? 'https://192.0.2.10:3100' : 'the master URL nodes use'}
          aria-describedby={missing ? 'registry-no-address' : undefined}
          aria-label="Built-in registry address"
          onChange={(e) => setUrlEdit(typed(urlEdit, e.target.value, row.url ?? ''))}
        />
      </label>
      {missing ? (
        <p id="registry-no-address" className="text-[12px] text-red md:pl-[172px]">
          No address yet. Enter the address your nodes use to reach this master.
        </p>
      ) : null}
      {url.newer ? <NewerNote stored={row.url ?? ''} /> : null}
      <label className="flex min-w-0 flex-col gap-1 md:flex-row md:items-center md:gap-3">
        <span className="text-[12px] text-tx2 md:w-40 md:shrink-0">Namespace</span>
        <input
          className={field}
          value={namespace.value}
          placeholder="vibemachine"
          aria-label="Built-in registry namespace"
          onChange={(e) => setNsEdit(typed(nsEdit, e.target.value, ns))}
        />
      </label>
      {namespace.newer ? <NewerNote stored={ns} /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          disabled={!changed || save.isPending}
          onClick={() => save.mutate({ url: url.value, namespace: namespace.value })}
        >
          {save.isPending ? 'Saving…' : 'Save address'}
        </Button>
        {save.error ? (
          <span className="text-[12px] text-red" role="alert">
            {conflict
              ? 'Not saved: the registry was changed elsewhere. The fields show it as it is now; check them and save again.'
              : errorMessage(save.error)}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function WhatItAdds() {
  return (
    <div className="mx-4 mt-1 mb-3.5 rounded-md border border-bd bg-s2 px-3.5 py-3 text-[13px]">
      <h3 className="mb-1.5 text-[13px] font-semibold">What a registry adds</h3>
      <ul className="list-disc space-y-1 pl-4.5 text-tx2">
        <li>A node pulls a project's run image that another node built, instead of building it again.</li>
        <li>Pipeline deploys pull the exact image that was tested; images survive a node reinstall.</li>
      </ul>
      <p className="mt-2 text-[12px] text-tx3">
        Without one nothing changes: every node builds and keeps its own images. The built-in registry needs no setup —
        pick builtin; a Gitea git provider has a registry too — pick its integration.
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
              {`${secs(r.ms)} · ${ago(r.at)} · ${r.node_name} · ${PROVENANCE_WORD[r.source]} setting · ${VERDICT[r.verdict].note}`}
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
