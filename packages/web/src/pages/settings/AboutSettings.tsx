/**
 * Settings › About (task 371, mockup `About.dc.html`): product and update state; the master's version with its commit
 * (dirty flag), build time (UTC and local), image, node protocol and uptime from `GET /version`; the nodes with their
 * VibeMachine versions, protocol, runtimes and connection (task VM-26); licence and third-party notices; "Copy
 * diagnostics" puts all of it on the clipboard as plain text. The master's memory and the database statistics are in
 * Settings › Diagnostics (VM-2790).
 */
import { useQuery } from '@tanstack/react-query';
import { nodeOfferedRuntimes } from '@vibem/shared';
import type { AuthMe, MasterStorage, MasterUpdateStatus, Node, VersionInfo } from '@vibem/shared';
import { Copy, Download } from 'lucide-react';
import { Link } from 'react-router';
import { promptInstall, useInstallState, type InstallState } from '../../lib/pwa.js';
import { api, errorMessage } from '../../lib/api.js';
import { useMe } from '../../auth/AuthGate.js';
import { useCopied } from '../../ui/clipboard.js';
import { ago, clock } from '../../ui/format.js';
import { type Tone, Card, CardHeader, ErrorLine, NodeStatePill, Note, Pill, QueryLoadError } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { ExpertOnly } from '../../ui/simple.js';
import { ServerSettingsCard } from './ServerSettingsCard.js';
import { bytes } from '../containers/model.js';
import { useNodeList, nodeState } from '../nodeModel.js';
import { useMasterUpdate, releaseLabel } from './SkipMasterRelease.js';

export const VERSION_KEY = ['system', 'version'] as const;

export function useVersion() {
  return useQuery({
    queryKey: VERSION_KEY,
    queryFn: () => api.ops.getVersion({}) as Promise<VersionInfo>,
    staleTime: 60_000,
  });
}

export const STORAGE_KEY = ['system', 'storage'] as const;

/** The data dir and its size (task VM-26): owner only; a failed request just leaves the row out. */
export function useStorage() {
  return useQuery({
    queryKey: STORAGE_KEY,
    queryFn: () => api.ops.getMasterStorage({}) as Promise<MasterStorage>,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** `18.4 GB · 120.0 GB free of 400.0 GB`; `≥` when the walk stopped early; the error when it could not measure. */
export function storageText(m: MasterStorage): string {
  const size = m.error ? m.error : `${m.truncated ? '≥ ' : ''}${bytes(m.bytes)}`;
  const disk = m.disk ? ` · ${bytes(m.disk.free_bytes)} free of ${bytes(m.disk.total_bytes)}` : '';
  return `${size}${disk}`;
}

/** The licence summary the web build writes (task VM-26); null when this build has none (UI served from sources). */
export interface LicenceSummary {
  total: number;
  by_license: Record<string, number>;
}

export function useLicences() {
  return useQuery({
    queryKey: ['system', 'licences'],
    queryFn: async (): Promise<LicenceSummary | null> => {
      const res = await fetch('/about/licenses.json', { cache: 'no-cache' });
      if (!res.ok || !(res.headers.get('content-type') ?? '').includes('json')) return null;
      return (await res.json()) as LicenceSummary;
    },
    staleTime: Infinity,
    retry: false,
  });
}

/** `3 d 4 h`, `2 h 5 min`, `40 s`. */
export function uptime(s: number): string {
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  if (m) return `${m} min`;
  return `${s} s`;
}

/**
 * Setup → the install's first succeeded run (VM-1657, local only): `42 min after setup` once it happened, else what is
 * still missing.
 */
export function firstRunText(first: AuthMe['first_run']): string | null {
  if (!first) return null;
  if (first.seconds === null) return 'no succeeded run yet';
  return `${uptime(first.seconds)} after setup`;
}

/** `2026-11-27 09:12 UTC · 09:12 local`. */
export function buildTime(iso: string | null): string {
  if (!iso) return 'not stamped (running from sources)';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const utc = `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
  return `${utc} · ${clock(iso)} local`;
}

/**
 * A node against the master (task VM-533): `current` = the same commit, `differs` = another version or commit,
 * `unknown` = the same version but one side has no commit (built from sources): never called current. A node that is
 * not connected (no `build`) is compared by version only.
 */
export function nodeBuildState(n: Node, info: VersionInfo): 'current' | 'differs' | 'unknown' {
  if (n.vibem_version !== info.version) return 'differs';
  if (!n.build) return 'current';
  const strip = (b: string) => b.replace(/-dirty$/, '');
  if (n.build.endsWith('+unknown') || !info.build || info.build.endsWith('+unknown')) return 'unknown';
  return strip(n.build) === strip(info.build) ? 'current' : 'differs';
}

/** Run runtimes a node offers (task 467); a node that never said = `docker` only, one without Docker = `host`. */
export function nodeRuntimes(n: Node): string {
  return nodeOfferedRuntimes(n).join(', ');
}

/** `3 d 4 h` since its connection was greeted; offline: when it was last seen (task VM-26). */
export function nodeConnected(n: Node, now = Date.now()): string {
  if (n.connected_at) {
    const s = Math.max(0, Math.round((now - Date.parse(n.connected_at)) / 1000));
    return uptime(s);
  }
  return n.last_heartbeat?.at ? `offline · seen ${ago(n.last_heartbeat.at)}` : 'never connected';
}

export function diagnostics(v: VersionInfo, nodes: Node[]): string {
  return [
    `VibeMachine ${v.build ?? v.version}`,
    `commit: ${v.commit ?? 'unknown'}${v.dirty ? ' (dirty)' : ''}`,
    `built: ${v.built_at ?? 'unknown'}`,
    `image: ${v.image ?? 'not in an image'}`,
    `api: ${v.api} · node protocol: ${v.protocol}`,
    `master uptime: ${uptime(v.uptime_s)}`,
    ...nodes.map(
      (n) =>
        `node ${n.name}${n.role === 'master+node' ? ' (in-process)' : ''}: ${n.build ?? n.vibem_version} · ${n.arch} · ` +
        `protocol ${n.protocol ?? '–'} · ${nodeRuntimes(n)} · ${nodeState(n)} · ${nodeConnected(n)}`,
    ),
  ].join('\n');
}

function Row({ label, children, copy }: { label: string; children: React.ReactNode; copy?: string }) {
  const [copied, doCopy] = useCopied();
  return (
    <div className="grid grid-cols-[140px_minmax(0,1fr)_auto] items-center gap-2 px-4 py-1.5 text-[13px] max-md:grid-cols-[110px_minmax(0,1fr)_auto]">
      <dt className="text-tx3">{label}</dt>
      <dd className="min-w-0 font-mono text-[12px] [overflow-wrap:anywhere] text-tx">{children}</dd>
      {copy ? (
        <Button label={`Copy ${label.toLowerCase()}`} onClick={() => doCopy(copy)}>
          <Copy size={14} aria-hidden="true" />
          {copied ? 'Copied' : 'Copy'}
        </Button>
      ) : (
        <span />
      )}
    </div>
  );
}

const INSTALL_TEXT: Record<InstallState, string> = {
  installed: 'Installed — VibeMachine runs as an app on this device.',
  available:
    'This browser can install VibeMachine as an app: its own window, a home-screen icon and the shell offline.',
  ios: 'On iPhone and iPad: Share → Add to Home Screen.',
  insecure:
    'Installing needs HTTPS (or localhost): this page is served over plain HTTP. Put the master behind HTTPS to install it and get push notifications.',
  unavailable:
    "Use your browser's “Install app” / “Add to Home screen” menu item; it appears once the browser considers the site installable.",
};

/** App install (task 85): what this browser can do, with the install button when it offers one. */
function AppCard() {
  const state = useInstallState();
  return (
    <Card>
      <CardHeader title="App" right={state === 'installed' ? <Pill tone="green">installed</Pill> : null} />
      <div className="flex min-w-0 flex-wrap items-center gap-3 px-4 py-3 text-[13px]">
        <p className="max-w-[72ch] min-w-0 flex-1 text-tx2">{INSTALL_TEXT[state]}</p>
        {state === 'available' ? (
          <Button kind="primary" onClick={() => void promptInstall()}>
            <Download size={14} aria-hidden="true" /> Install app
          </Button>
        ) : null}
      </div>
    </Card>
  );
}

/** Version, build and commit in one line (VM-2790): `0.5.4+d49ac00c · commit d49ac00cd82f · uncommitted changes`. */
export function versionText(v: VersionInfo): string {
  const commit = v.commit ? v.commit.slice(0, 12) : 'unknown';
  return `${v.build ?? v.version} · commit ${commit}${v.dirty ? ' · uncommitted changes' : ''}`;
}

/** What its Copy button copies: the same with the full commit. */
export function versionCopy(v: VersionInfo): string {
  return `${v.build ?? v.version}${v.commit ? ` (${v.commit})` : ''}`;
}

/** The update state in two or three words; the Updates page has the rest. */
export function updateState(s: Pick<MasterUpdateStatus, 'available' | 'latest' | 'skipped' | 'error' | 'checked_at'>): {
  tone: Tone;
  text: string;
} {
  if (s.available && s.latest) {
    const label = `${releaseLabel(s.latest)} available`;
    return s.skipped ? { tone: 'gray', text: `${label} (skipped)` } : { tone: 'blue', text: label };
  }
  if (s.error) return { tone: 'yellow', text: 'update check failed' };
  if (!s.checked_at) return { tone: 'gray', text: 'updates not checked yet' };
  return s.latest ? { tone: 'green', text: 'up to date' } : { tone: 'gray', text: 'no release found' };
}

/** Links to Updates; nothing while loading or for users who may not read the update status. */
function UpdatePill() {
  const { data } = useMasterUpdate();
  if (!data) return null;
  const { tone, text } = updateState(data);
  return (
    <Link to="/settings/updates" className="hover:underline" data-testid="about-update">
      <Pill tone={tone}>{text}</Pill>
    </Link>
  );
}

export function AboutSettings() {
  const v = useVersion();
  const nodes = useNodeList();
  const storage = useStorage();
  const me = useMe();
  const firstRun = firstRunText(me.data?.first_run);
  const [copied, copy] = useCopied();
  if (v.error) return <QueryLoadError what="the version" q={v} />;
  if (!v.data) return <Note>Loading…</Note>;
  const info = v.data;
  const list = nodes.data ?? [];
  return (
    <div className="flex flex-col gap-3">
      <Card>
        <div className="flex min-w-0 flex-wrap items-center gap-3 px-4 py-4">
          <div className="min-w-0 flex-1">
            <p className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="text-[18px] font-[650]">VibeMachine</span>
              <UpdatePill />
              {info.dirty ? <Pill tone="yellow">dirty build</Pill> : null}
            </p>
            <p className="text-[13px] text-tx3">Self-hosted autonomous development · MIT licence</p>
          </div>
          <Button onClick={() => copy(diagnostics(info, list))}>
            <Copy size={14} aria-hidden="true" />
            {copied ? 'Copied' : 'Copy diagnostics'}
          </Button>
        </div>
      </Card>
      <Card>
        <CardHeader title="Installation" />
        <dl className="py-1.5">
          <Row label="Version" copy={versionCopy(info)}>
            {versionText(info)}
          </Row>
          <Row label="Build time">{buildTime(info.built_at)}</Row>
          <Row label="Image" {...(info.image ? { copy: info.image } : {})}>
            {info.image ?? 'not in an image'}
          </Row>
          <Row label="API">{info.api}</Row>
          <Row label="Node protocol">{`${info.protocol} (accepts ${info.protocol - 1}–${info.protocol})`}</Row>
          <Row label="Master uptime">{uptime(info.uptime_s)}</Row>
          {firstRun ? (
            <Row label="First run">
              <span data-testid="about-first-run" title="Recorded once on this master; never sent anywhere">
                {firstRun}
              </span>
            </Row>
          ) : null}
          {storage.data ? (
            <Row label="Data dir" copy={storage.data.data_dir}>
              {storage.data.data_dir}
              <span className="text-tx3"> · {storageText(storage.data)}</span>
            </Row>
          ) : storage.isPending ? (
            <Row label="Data dir">
              <span className="text-tx3">measuring…</span>
            </Row>
          ) : null}
        </dl>
      </Card>
      <ExpertOnly>
        <ServerSettingsCard />
      </ExpertOnly>
      <AppCard />
      <Card>
        <CardHeader title="Nodes" right={<span className="font-mono">{list.length || ''}</span>} />
        {nodes.error ? (
          <ErrorLine className="px-4 py-3 text-[13px]">{errorMessage(nodes.error)}</ErrorLine>
        ) : list.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">{nodes.data ? 'No nodes.' : 'Loading…'}</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-[13px]" aria-label="Node versions">
              <thead className="text-[12px] text-tx3 max-md:hidden">
                <tr className="border-b border-bd">
                  <th className="px-4 py-2 font-normal">Node</th>
                  <th className="px-2 py-2 font-normal">Version</th>
                  <th className="px-2 py-2 font-normal">Protocol</th>
                  <th className="px-2 py-2 font-normal">Runtimes</th>
                  <th className="px-2 py-2 font-normal">Connected</th>
                  <th className="px-4 py-2 font-normal">State</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bd">
                {list.map((n) => {
                  const state = nodeState(n);
                  return (
                    <tr
                      key={n.id}
                      className="align-middle max-md:flex max-md:flex-wrap max-md:items-center max-md:gap-x-3 max-md:px-4 max-md:py-2"
                    >
                      <td
                        className="max-w-[260px] truncate px-4 py-2 font-semibold max-md:max-w-none max-md:basis-full max-md:p-0"
                        title={n.name}
                      >
                        {n.name}
                        {n.role === 'master+node' ? (
                          <span className="ml-1.5 text-[12px] font-normal text-tx3">(in-process)</span>
                        ) : null}
                      </td>
                      <td className="px-2 py-2 font-mono text-[12px] max-md:p-0">{n.build ?? n.vibem_version}</td>
                      <td
                        className="px-2 py-2 font-mono text-[12px] text-tx2 max-md:p-0"
                        title={n.protocol === null || n.protocol === undefined ? 'not connected' : undefined}
                      >
                        <span className="md:hidden">protocol </span>
                        {n.protocol ?? '–'}
                      </td>
                      <td className="px-2 py-2 font-mono text-[12px] text-tx2 max-md:p-0">{nodeRuntimes(n)}</td>
                      <td className="px-2 py-2 text-[12px] text-tx3 max-md:p-0">{nodeConnected(n)}</td>
                      <td className="px-4 py-2 max-md:p-0">
                        <span className="flex flex-wrap gap-1">
                          <NodeStatePill state={state} />
                          {(() => {
                            const b = nodeBuildState(n, info);
                            if (b === 'current') return <Pill tone="tx3">current</Pill>;
                            if (b === 'unknown') {
                              return (
                                <Pill
                                  tone="tx3"
                                  title="The node or the master runs without a build stamp (from sources)"
                                >
                                  build unknown
                                </Pill>
                              );
                            }
                            return (
                              <Pill tone="yellow" title={`The master runs ${info.build ?? info.version}`}>
                                differs from master
                              </Pill>
                            );
                          })()}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <LicenceCard />
    </div>
  );
}

/** Licence and third-party notices (task VM-26): links to the files and the bundled packages per licence. */
function LicenceCard() {
  const licences = useLicences();
  const summary = licences.data ?? null;
  return (
    <Card>
      <CardHeader title="Licence and third-party notices" />
      <p className="px-4 pt-3 text-[13px] text-tx2">
        VibeMachine is MIT licensed (<span className="font-mono">LICENSE</span>).{' '}
        {summary ? `It bundles ${summary.total} open-source packages, ` : 'Its dependencies are '}
        all under permissive licences (MIT, Apache-2.0, BSD, ISC, 0BSD; fonts OFL-1.1) — checked by the build gate;
        copied snippets are attributed in <span className="font-mono">THIRD_PARTY.md</span>.
      </p>
      {summary ? (
        <ul className="flex flex-wrap gap-1.5 px-4 pt-2 pb-3" aria-label="Bundled packages by licence">
          {Object.entries(summary.by_license).map(([licence, n]) => (
            <li key={licence}>
              <Pill tone="tx3">
                {licence} <span className="font-mono">{n}</span>
              </Pill>
            </li>
          ))}
        </ul>
      ) : (
        <div className="pb-3" />
      )}
      {summary ? (
        <p className="flex flex-wrap gap-x-4 gap-y-1 border-t border-bd px-4 py-2 text-[13px]">
          <a href="/about/LICENSE.txt" target="_blank" rel="noreferrer" className="text-blue hover:underline">
            View LICENSE (MIT)
          </a>
          <a href="/about/THIRD_PARTY.txt" target="_blank" rel="noreferrer" className="text-blue hover:underline">
            View THIRD_PARTY.md
          </a>
        </p>
      ) : null}
    </Card>
  );
}
