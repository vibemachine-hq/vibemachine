/**
 * Everything about a node's machine on its page (task VM-133): hardware, disks, OS, Docker, host runtime, network and
 * VibeMachine, from the heartbeat's `system` facts (collected once a minute) and the live heartbeat. Older nodes send
 * no `system`: the card says so instead of showing empty rows.
 */
import type { Node, NodeSystemInfo } from '@vibem/shared';
import type { ReactNode } from 'react';
import { Card, CardHeader, Note } from '../ui/kit.js';
import { useCatalogText, useKitMode } from '../ui/simple.js';
import { ago } from '../ui/format.js';
import { Field } from './controls.js';

/**
 * One size format (VM-705): `512 MB`, `7.9 GB` (one decimal under 10 GB), `293 GB`, `3.6 TB` — no mixed precision in a
 * line and TB-sized disks in TB.
 */
export function gb(mb: number): string {
  if (mb < 1024) return `${Math.round(mb)} MB`;
  const g = mb / 1024;
  if (g < 10) return `${g.toFixed(1)} GB`;
  if (g < 1024) return `${Math.round(g)} GB`;
  return `${(g / 1024).toFixed(1)} TB`;
}

/** `3 d 4 h`, `5 h 12 min`, `7 min`. */
export function uptimeText(s: number): string {
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d) return `${d} d ${h} h`;
  if (h) return `${h} h ${m} min`;
  return `${m} min`;
}

/** Pending OS updates of the host (task VM-37): `3 pending (1 security) · reboot required · apt, checked 2 h ago`. */
export function updatesText(u: NonNullable<NodeSystemInfo['updates']>): string {
  if (u.source === 'unavailable') return `not checked: ${u.error ?? 'unavailable'}`;
  if (!u.manager) return 'no known package manager';
  const parts = [
    u.count ? `${u.count} pending${u.security ? ` (${u.security} security)` : ''}` : 'up to date',
    ...(u.reboot_required ? ['reboot required'] : []),
    `${u.manager}, checked ${ago(u.checked_at)}`,
  ];
  return parts.join(' · ') + (u.error ? ` · ${u.error}` : '');
}

/**
 * Container platforms (task VM-509): native, then the ones the host emulates under QEMU (test containers only), or why
 * there are none.
 */
export function PlatformsValue({ p }: { p: NonNullable<NodeSystemInfo['platforms']> }) {
  const summary = [`${p.native} (native)`, ...p.emulated.map((x) => `${x} (QEMU)`)].join(', ');
  const state =
    p.source === 'unknown' && !p.emulated.length ? 'emulation unknown' : p.emulated.length ? null : 'no emulation';
  return (
    <span title={`checked ${p.checked_at}`}>
      {mono(state ? `${summary} · ${state}` : summary)}
      {p.note ? <span className="block text-[12px] text-tx3">{p.note}</span> : null}
    </span>
  );
}

/**
 * A Mac node's Xcode (task VM-2170): `16.2 (build 16C5032a)`; without Xcode `not installed · Command Line Tools` when
 * `xcrun` works, else `not installed`.
 */
export function xcodeText(m: NonNullable<NodeSystemInfo['macos']>): string {
  if (m.xcode) return m.xcode_build ? `${m.xcode} (build ${m.xcode_build})` : m.xcode;
  return m.xcrun ? 'not installed · Command Line Tools' : 'not installed';
}

/** Available simulators (task VM-2170): `12 available`, `none`, `unknown`. */
export function simulatorsText(m: NonNullable<NodeSystemInfo['macos']>): string {
  if (m.simulators === null) return m.xcode ? 'unknown' : '—';
  return m.simulators ? `${m.simulators} available` : 'none';
}

function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="min-w-0 px-4 py-2.5">
      <h3 className="mb-1 text-[12px] font-semibold text-tx2">{title}</h3>
      {children}
    </section>
  );
}

const mono = (v: ReactNode) => <span className="break-words font-mono text-[12px]">{v}</span>;
const or = (v: string | null | undefined, fallback = '—') => (v ? v : fallback);

/**
 * The node agent's own memory (task VM-551): `85 MB RSS · 160 of 256 MB limit (63%) · peak 230 MB`; no limit known →
 * `85 MB RSS · no limit`; newer nodes add their V8 heap: `· heap 60 of 163 MB (37%)` (VM-592), and what was left
 * after the last major GC once there was one: `· 41 MB live` (VM-726).
 */
export function agentMemoryText(m: NonNullable<NonNullable<Node['last_heartbeat']>['agent_memory']>): string {
  const parts = [`${m.rss_mb} MB RSS`];
  if (m.limit_mb !== null && m.used_mb !== null) {
    parts.push(`${m.used_mb} of ${m.limit_mb} MB limit (${Math.round((m.used_mb / m.limit_mb) * 100)}%)`);
  } else if (m.limit_mb === null) {
    parts.push('no limit');
  }
  if (m.peak_mb !== null) parts.push(`peak ${m.peak_mb} MB`);
  // The V8 heap has its own limit (VM-592): the agent aborts there even far below the container limit.
  if (m.heap_used_mb !== undefined && m.heap_limit_mb !== undefined && m.heap_limit_mb > 0) {
    parts.push(
      `heap ${m.heap_used_mb} of ${m.heap_limit_mb} MB (${Math.round((m.heap_used_mb / m.heap_limit_mb) * 100)}%)`,
    );
    if (m.heap_live_mb !== undefined) parts.push(`${m.heap_live_mb} MB live`);
  }
  return parts.join(' · ');
}

export function NodeSystemCard({ node: n }: { node: Node }) {
  const simple = useKitMode() === 'simple';
  const words = useCatalogText();
  const hb = n.last_heartbeat;
  const sys = hb?.system as NodeSystemInfo | undefined;
  return (
    <Card>
      <CardHeader
        title="System"
        right={sys ? <span title={sys.collected_at}>collected {ago(sys.collected_at)}</span> : null}
      />
      {!sys ? (
        <div className="px-4 py-3">
          <Note>
            {hb
              ? words(
                  'This node does not report system facts yet (it runs an older VibeMachine, or the first collection is still running).',
                )
              : 'No heartbeat yet.'}
          </Note>
        </div>
      ) : (
        <div className="divide-y divide-bd">
          <div className="min-w-0 divide-y divide-bd">
            <Group title="Hardware">
              <Field label="CPU">
                {mono(`${or(sys.cpu.model, 'unknown')} · ${sys.cpu.cores} cores · ${sys.os.arch}`)}
              </Field>
              <Field label="Memory">
                {mono(hb?.ram ? `${gb(hb.ram.total_mb)} (${gb(hb.ram.free_mb)} free)` : '—')}
              </Field>
              <Field label="Swap">
                {mono(
                  sys.swap && sys.swap.total_mb > 0
                    ? `${gb(sys.swap.total_mb)} (${gb(sys.swap.free_mb)} free)`
                    : 'none',
                )}
              </Field>
              <Field label="Temperature">
                {mono(
                  `${typeof hb?.temperature === 'number' ? `${Math.round(hb.temperature)} °C` : '—'}${hb?.throttling && hb.throttling !== '0x0' ? ` · throttling ${hb.throttling}` : ''}`,
                )}
              </Field>
              {hb?.agent_memory ? (
                // The in-process node of master+node shares the master's process and container (task VM-600).
                <Field label={hb.agent_memory.with_master ? words('Master + node') : words('Node agent')}>
                  {mono(agentMemoryText(hb.agent_memory))}
                </Field>
              ) : null}
            </Group>
            <Group title="Disks">
              {sys.mounts.length === 0 ? (
                <span className="text-[13px] text-tx3">none reported</span>
              ) : (
                <ul className="space-y-0.5" aria-label="Mounts">
                  {sys.mounts.map((m) => (
                    <li key={m.path} className="flex min-w-0 justify-between gap-3 font-mono text-[12px]">
                      {/* Only the path is cut, the filesystem stays visible (VM-705). */}
                      <span className="flex min-w-0 gap-1.5">
                        <span className="min-w-0 truncate" title={m.path}>
                          {m.path}
                        </span>{' '}
                        <span className="shrink-0 text-tx3">{m.fs}</span>
                      </span>
                      <span className="shrink-0 text-tx2">{`${gb(m.free_mb)} free of ${gb(m.total_mb)}`}</span>
                    </li>
                  ))}
                </ul>
              )}
            </Group>
            <Group title="Operating system">
              <Field label="OS">{mono(or(sys.os.name))}</Field>
              <Field label="Kernel">{mono(sys.os.kernel)}</Field>
              <Field label="Host name">{mono(sys.hostname)}</Field>
              <Field label="Uptime">{mono(uptimeText(sys.uptime_s))}</Field>
              {sys.updates ? <Field label="Updates">{mono(updatesText(sys.updates))}</Field> : null}
            </Group>
            {sys.macos ? (
              // Mac nodes only (task VM-2170): what Xcode/iOS work can count on; tasks target it with label xcode.
              <Group title="macOS">
                <Field label="Version">{mono(or(sys.macos.version))}</Field>
                <Field label="Xcode">{mono(xcodeText(sys.macos))}</Field>
                <Field label="SDKs">{mono(sys.macos.sdks.join(', ') || 'none')}</Field>
                <Field label="Simulators">{mono(simulatorsText(sys.macos))}</Field>
              </Group>
            ) : null}
          </div>
          <div className="min-w-0 divide-y divide-bd">
            <Group title="Docker">
              {sys.docker ? (
                <>
                  <Field label="Version">{mono(or(sys.docker.version))}</Field>
                  <Field label="Storage">{mono(`${or(sys.docker.storage_driver)} · ${or(sys.docker.root_dir)}`)}</Field>
                  <Field label="cgroup">
                    {mono(
                      `v${or(sys.docker.cgroup_version, '?')} · ${or(sys.docker.cgroup_driver)}${sys.docker.rootless ? ' · rootless' : ''}`,
                    )}
                  </Field>
                  <Field label="Runtimes">{mono(sys.docker.runtimes.join(', ') || '—')}</Field>
                  <Field label="Platforms">
                    {sys.platforms ? <PlatformsValue p={sys.platforms} /> : mono(words('not reported (older node)'))}
                  </Field>
                </>
              ) : (
                <span className="text-[13px] text-tx3">{words('not reachable from the node')}</span>
              )}
            </Group>
            <Group title="Host">
              <Field label="systemd">{mono(or(sys.host.systemd, 'none'))}</Field>
              <Field label="Host runtime">{mono(or(sys.host.host_runtime))}</Field>
              <Field label={simple ? 'VibeMachine runs' : 'Node runs'}>
                {mono(sys.host.in_container ? 'in a container' : 'on the host')}
              </Field>
              {sys.host.isolation_gaps?.length ? (
                // What the host runtime cannot enforce (task VM-2170, macOS: VM-2167): shown, never silently skipped.
                <Field label="Not enforced">
                  <ul className="list-disc space-y-0.5 pl-4 text-[12px] text-yellow" aria-label="Isolation gaps">
                    {sys.host.isolation_gaps.map((g) => (
                      <li key={g} className="break-words">
                        {g}
                      </li>
                    ))}
                  </ul>
                </Field>
              ) : null}
            </Group>
            <Group title="Network">
              <Field label="Addresses">
                {mono(sys.network.addresses.map((a) => `${a.address} (${a.iface})`).join(', ') || '—')}
              </Field>
              <Field label="Master">{mono(or(sys.network.master_url))}</Field>
              <Field label="Clock skew">
                {mono(typeof hb?.clock_skew_ms === 'number' ? `${Math.round(hb.clock_skew_ms)} ms` : '—')}
              </Field>
            </Group>
            <Group title="VibeMachine">
              <Field label="Version">{mono(`${sys.vibem.version} · protocol ${sys.vibem.protocol}`)}</Field>
              <Field label="Data dir">{mono(or(sys.vibem.data_dir))}</Field>
              <Field label="Tools">
                {mono(
                  Object.entries(hb?.clis ?? {})
                    .map(([k, v]) => `${k} ${v}`)
                    .join(', ') || '—',
                )}
              </Field>
              <Field label="Accounts">{mono((hb?.accounts ?? []).join(', ') || 'none')}</Field>
            </Group>
          </div>
        </div>
      )}
    </Card>
  );
}
