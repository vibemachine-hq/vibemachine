/**
 * Settings › Preview DNS (task 376, mockup PreviewDNS.dc.html; backend task 271, decision 47): where per-run preview
 * origins `<run>-<port>.<suffix>` live — the public wildcard IP DNS (sslip.io default, nip.io alternative), an own
 * wildcard domain, or off (sandboxed path mode). The choice is config `preview.host`, staged in the page's Save bar;
 * "Check DNS" resolves a random name under the saved suffix on the master. Record instructions per DNS server follow
 * docs/PREVIEW-DNS.md.
 */
import { useMutation, useQuery } from '@tanstack/react-query';
import type { PreviewDnsCheck, PreviewSettings } from '@vibem/shared';
import { useEffect, useState } from 'react';
import { api, errorMessage } from '../../lib/api.js';
import type { ConfigEditing } from '../../ui/ConfigEditor.js';
import type { ConfigRow } from '../../ui/config.js';
import { Card, CardHeader, Chip, ErrorLine, Note, Pill, SCROLL_FADE } from '../../ui/kit.js';
import { Button, Segmented } from '../controls.js';
import { configValue, stageValue } from './GeneralSettings.js';

export const PREVIEW_SETTINGS_KEY = ['settings', 'preview'] as const;

type Mode = 'public' | 'own' | 'off';
const PUBLIC = /^(\d{1,3}(?:-\d{1,3}){3})\.(sslip\.io|nip\.io)$/;
const DNS_NAME = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

const NOT_A_NAME = 'Expected a lower-case DNS name such as preview.home.lan';

/** The mode a `preview.host` value stands for (null = the default, sslip.io unless the master sets an env suffix). */
export function previewMode(host: string | null | undefined): Mode {
  if (host === 'off') return 'off';
  if (host == null || PUBLIC.test(host)) return 'public';
  return 'own';
}

const field =
  'h-9 w-full min-w-0 rounded-md border border-bd bg-s1 px-2.5 text-[13px] text-tx placeholder:text-tx3 hover:border-tx3 max-md:h-11';

export function PreviewDnsSettings({ rows, editing }: { rows: readonly ConfigRow[]; editing: ConfigEditing }) {
  const settings = useQuery({
    queryKey: PREVIEW_SETTINGS_KEY,
    queryFn: () => api.ops.getPreviewSettings() as Promise<PreviewSettings>,
  });
  const host = configValue(rows, editing, 'preview.host') as string | null | undefined;
  // "Own domain" is chosen before a valid name is typed, so the picked mode wins over the stored value until then.
  const [picked, setPicked] = useState<Mode | null>(null);
  const mode = picked === 'own' ? 'own' : previewMode(host);
  const ip = settings.data?.master_ip ?? null;
  const dashed = ip ? ip.replaceAll('.', '-') : null;
  const service = host && PUBLIC.test(host) ? PUBLIC.exec(host)![2]! : 'sslip.io';
  const [own, setOwn] = useState(previewMode(host) === 'own' && host ? host : '');
  const pendingChange = editing.pending.has('preview.host');
  // Discard empties the edit behind the field: it shows the saved name again.
  useEffect(() => {
    if (!pendingChange && mode === 'own' && own) setOwn(previewMode(host) === 'own' && host ? host : '');
  }, [pendingChange]);
  const [result, setResult] = useState<PreviewDnsCheck | null>(null);
  const check = useMutation({
    mutationFn: () => api.ops.checkPreviewDns() as Promise<PreviewDnsCheck>,
    onSuccess: setResult,
  });
  const set = (v: string | null) => stageValue(rows, editing, 'preview.host', v);
  // A name that is none yet is staged as typed, marked invalid, so Save waits for it; no name = no edit (VM-2592).
  const setOwnName = (v: string) => {
    setOwn(v);
    setPicked('own');
    if (v === '') editing.undo('preview.host');
    else stageValue(rows, editing, 'preview.host', v, DNS_NAME.test(v) ? undefined : NOT_A_NAME);
  };
  const pickMode = (m: Mode) => {
    // A check result belongs to the mode it was made for (task 392).
    setResult(null);
    check.reset();
    setPicked(m);
    if (m === 'off') set('off');
    else if (m === 'public') set(null);
    else setOwnName(own);
  };
  const suffix =
    mode === 'off'
      ? null
      : mode === 'own'
        ? own || 'preview.home.lan'
        : host && PUBLIC.test(host)
          ? host
          : ((settings.data?.source === 'env' ? settings.data.suffix : null) ??
            (dashed ? `${dashed}.sslip.io` : '<master-ip>.sslip.io'));
  return (
    <div className="flex flex-col gap-3">
      <Card>
        {/* The 'now: <suffix>' note wraps below the title on the phone instead of cutting it (VM-1828). */}
        <CardHeader
          wrap
          phone="untitled"
          title="Preview DNS"
          right={
            settings.data ? (
              // The host name in mono, like every host on the page (VM-732).
              <span className="text-[12px] text-tx3">
                {'now: '}
                {settings.data.suffix ? (
                  <span className="font-mono [overflow-wrap:anywhere] text-tx2">{settings.data.suffix}</span>
                ) : (
                  'path mode only'
                )}
                {` (${settings.data.source})`}
              </span>
            ) : undefined
          }
        />
        <div className="flex flex-col gap-3 px-4 py-3">
          <p className="text-[13px] text-tx2">
            App previews of runs open at their own origin{' '}
            <span className="font-mono text-tx">{'<run>-<port>.<suffix>'}</span>, proxied through the master. The suffix
            must resolve to the master&rsquo;s address from your devices.
          </p>
          <div>
            <Segmented
              label="Preview DNS mode"
              options={['public', 'own', 'off'] as const}
              labels={{ public: 'Public wildcard IP DNS', own: 'Own wildcard domain', off: 'Off' }}
              value={mode}
              onChange={pickMode}
            />
          </div>
          {mode === 'public' ? (
            <div className="flex flex-col gap-2">
              <p className="max-w-[72ch] text-[13px] text-tx2">
                Zero setup: works in LAN and VPN without any DNS change. Needs outbound DNS to the public resolver.
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Segmented
                  label="Public DNS service"
                  options={['sslip.io', 'nip.io'] as const}
                  value={service as 'sslip.io' | 'nip.io'}
                  disabled={!dashed}
                  onChange={(s) => set(s === 'sslip.io' ? null : `${dashed}.${s}`)}
                />
                <span className="font-mono text-[12px] text-tx3">{`example: 713-8080.${suffix}`}</span>
              </div>
            </div>
          ) : mode === 'own' ? (
            <div className="flex flex-col gap-1">
              <input
                aria-label="Own wildcard domain"
                value={own}
                placeholder="preview.home.lan"
                aria-invalid={own !== '' && !DNS_NAME.test(own) ? true : undefined}
                onChange={(e) => setOwnName(e.target.value.trim().toLowerCase())}
                className={`${field} max-w-[320px] font-mono ${own && !DNS_NAME.test(own) ? 'border-red' : ''}`}
              />
              <span className="font-mono text-[12px] text-tx3">{`example: 713-8080.${suffix}`}</span>
              {own && !DNS_NAME.test(own) ? (
                <span className="text-[12px] text-red">{NOT_A_NAME}.</span>
              ) : own === '' ? (
                <span className="text-[12px] text-tx3">Type a name: without one nothing changes.</span>
              ) : null}
            </div>
          ) : (
            <Note>
              Previews open only in the sandboxed path mode (<span className="font-mono">/api/v1/preview/…</span>):
              server-rendered pages work, single-page apps that call their own API usually do not.
            </Note>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <Button disabled={check.isPending || pendingChange || mode === 'off'} onClick={() => check.mutate()}>
              Check DNS
            </Button>
            <span className="text-[12px] text-tx3">
              {pendingChange
                ? 'Save first — the check uses the saved setting.'
                : 'Resolves a random name on the master.'}
            </span>
          </div>
          {check.error ? <ErrorLine className="text-[12px]">{errorMessage(check.error)}</ErrorLine> : null}
          {result && !pendingChange && mode !== 'off' ? <CheckResult r={result} /> : null}
          <p className="text-[12px] text-tx3">
            TLS: previews are plain HTTP until public HTTPS is set up (coming later).
          </p>
        </div>
      </Card>
      {mode === 'own' ? <Instructions domain={own || 'preview.home.lan'} ip={ip ?? '192.0.2.10'} /> : null}
    </div>
  );
}

function CheckResult({ r }: { r: PreviewDnsCheck }) {
  return (
    <div className="rounded-md border border-bd bg-s1 px-3 py-2" aria-label="DNS check result">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[13px] font-semibold">{`Check result · ${r.suffix ?? '–'}`}</span>
        <Pill tone={r.ok ? 'green' : 'red'}>{r.ok ? 'working' : 'not working'}</Pill>
      </div>
      <p className="mt-1 font-mono text-[12px] text-tx2">
        {`${r.host ?? '–'} → ${r.addresses.length ? r.addresses.join(', ') : 'no address'}`}
        {r.expected.length ? ` (expected ${r.expected.join(', ')})` : ''}
      </p>
      <p className={`mt-1 text-[12px] ${r.ok ? 'text-tx3' : 'text-red'}`}>{r.message}</p>
      <p className="mt-1 text-[12px] text-tx3">
        The master resolved the name; your devices may use another DNS server (VPN) — open a preview from them to be
        sure.
      </p>
    </div>
  );
}

const GUIDES = ['Router / dnsmasq', 'Pi-hole', 'AdGuard Home', 'Umbrel', 'WireGuard VPN DNS'] as const;

/** How to add `*.<domain>` → master per DNS server (docs/PREVIEW-DNS.md). */
export function guideText(guide: (typeof GUIDES)[number], domain: string, ip: string): string {
  switch (guide) {
    case 'Router / dnsmasq':
      return `# dnsmasq (e.g. /etc/dnsmasq.d/vibem.conf), then restart dnsmasq\naddress=/${domain}/${ip}`;
    case 'Pi-hole':
      return `echo 'address=/${domain}/${ip}' | sudo tee /etc/dnsmasq.d/99-vibem-preview.conf\n# Pi-hole v6: enable misc.etc_dnsmasq_d (Settings → All settings → Miscellaneous)\npihole restartdns`;
    case 'AdGuard Home':
      return `Filters → DNS rewrites → Add DNS rewrite\n  domain: *.${domain}\n  answer: ${ip}`;
    case 'Umbrel':
      return `Umbrel has no DNS server of its own: install Pi-hole or AdGuard Home from the App Store,\nadd the record there, and set that app as the DNS server in your router.`;
    case 'WireGuard VPN DNS':
      return `# client [Interface]: a DNS server that has the record (your Pi-hole / AdGuard)\nDNS = <pi-hole address>`;
  }
}

function Instructions({ domain, ip }: { domain: string; ip: string }) {
  const [guide, setGuide] = useState<(typeof GUIDES)[number]>(GUIDES[0]);
  return (
    <Card>
      <CardHeader title="How to add a wildcard record" />
      <div className={`flex gap-1.5 overflow-x-auto border-b border-bd px-4 py-2 ${SCROLL_FADE}`}>
        {GUIDES.map((g) => (
          <Chip key={g} active={guide === g} onClick={() => setGuide(g)}>
            {g}
          </Chip>
        ))}
      </div>
      <pre className="overflow-x-auto px-4 py-3 font-mono text-[12px] whitespace-pre text-tx2">
        {guideText(guide, domain, ip)}
      </pre>
      <p className="border-t border-bd px-4 py-2 text-[12px] text-tx3">
        Full step-by-step guide: <span className="font-mono">docs/PREVIEW-DNS.md</span> in the VibeMachine repository.
      </p>
    </Card>
  );
}
