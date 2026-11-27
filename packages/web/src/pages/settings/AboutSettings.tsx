/**
 * Settings › About (task 371, mockup `About.dc.html`): the master's version, commit (dirty flag), build time (UTC and
 * local), image, node protocol and uptime from `GET /version`; the nodes with their VibeMachine versions; licence and
 * third-party notices; "Copy diagnostics" puts all of it on the clipboard as plain text.
 */
import { useQuery } from '@tanstack/react-query';
import type { Node, VersionInfo } from '@vibem/shared';
import { Copy } from 'lucide-react';
import { api, errorMessage } from '../../lib/api.js';
import { useCopied } from '../../ui/clipboard.js';
import { ago } from '../../ui/format.js';
import { Card, CardHeader, Note, Pill } from '../../ui/kit.js';
import { Button } from '../controls.js';
import { nodeState, useNodeList } from '../NodesPage.js';

export const VERSION_KEY = ['system', 'version'] as const;

export function useVersion() {
  return useQuery({
    queryKey: VERSION_KEY,
    queryFn: () => api.ops.getVersion({}) as Promise<VersionInfo>,
    staleTime: 60_000,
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

/** `2026-11-27 09:12 UTC · 09:12 local`. */
export function buildTime(iso: string | null): string {
  if (!iso) return 'not stamped (running from sources)';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const utc = `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 16)} UTC`;
  const local = d.toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${utc} · ${local} local`;
}

export function diagnostics(v: VersionInfo, nodes: Node[]): string {
  return [
    `VibeMachine ${v.version}`,
    `commit: ${v.commit ?? 'unknown'}${v.dirty ? ' (dirty)' : ''}`,
    `built: ${v.built_at ?? 'unknown'}`,
    `image: ${v.image ?? 'not in an image'}`,
    `api: ${v.api} · node protocol: ${v.protocol}`,
    `master uptime: ${uptime(v.uptime_s)}`,
    ...nodes.map((n) => `node ${n.name}: ${n.vibem_version} · ${n.arch} · ${nodeState(n)}`),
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

export function AboutSettings() {
  const v = useVersion();
  const nodes = useNodeList();
  const [copied, copy] = useCopied();
  if (v.error) return <Note tone="red">{errorMessage(v.error)}</Note>;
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
              <span className="font-mono text-[14px] text-tx2">{info.version}</span>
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
        <CardHeader title="Version" />
        <dl className="py-1.5">
          <Row label="Version">{info.version}</Row>
          <Row label="Commit" {...(info.commit ? { copy: info.commit } : {})}>
            {info.commit ? `${info.commit.slice(0, 12)}${info.dirty ? ' · uncommitted changes' : ''}` : 'unknown'}
          </Row>
          <Row label="Build time">{buildTime(info.built_at)}</Row>
          <Row label="Image" {...(info.image ? { copy: info.image } : {})}>
            {info.image ?? 'not in an image'}
          </Row>
          <Row label="API">{info.api}</Row>
          <Row label="Node protocol">{info.protocol}</Row>
          <Row label="Master uptime">{uptime(info.uptime_s)}</Row>
        </dl>
      </Card>
      <Card>
        <CardHeader title="Nodes" right={<span className="font-mono">{list.length || ''}</span>} />
        {nodes.error ? (
          <p className="px-4 py-3 text-[13px] text-red">{errorMessage(nodes.error)}</p>
        ) : list.length === 0 ? (
          <p className="px-4 py-3 text-[13px] text-tx3">{nodes.data ? 'No nodes.' : 'Loading…'}</p>
        ) : (
          <ul className="divide-y divide-bd">
            {list.map((n) => {
              const state = nodeState(n);
              return (
                <li key={n.id} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-[13px]">
                  <span className="min-w-0 flex-1 truncate font-semibold max-md:basis-full" title={n.name}>
                    {n.name}
                  </span>
                  <span className="font-mono text-[12px]">{n.vibem_version}</span>
                  {n.vibem_version !== info.version ? <Pill tone="yellow">differs from master</Pill> : null}
                  <span className="text-[12px] text-tx3">{n.arch}</span>
                  <span className="text-[12px] text-tx3">
                    {n.last_heartbeat?.at ? `seen ${ago(n.last_heartbeat.at)}` : 'never seen'}
                  </span>
                  <Pill tone={state === 'ready' ? 'green' : state === 'unreachable' ? 'red' : 'tx2'}>{state}</Pill>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
      <Card>
        <CardHeader title="Licence and third-party notices" />
        <p className="px-4 py-3 text-[13px] text-tx2">
          VibeMachine is MIT licensed (<span className="font-mono">LICENSE</span>). Its dependencies are all under
          permissive licences (MIT, Apache-2.0, BSD, ISC, 0BSD) — checked by the build gate; copied snippets are
          attributed in <span className="font-mono">THIRD_PARTY.md</span> in the repository.
        </p>
      </Card>
    </div>
  );
}
