# Preview DNS

VibeMachine serves every app port a run opens (e.g. a dev server on 5173) on its **own host name**:
`<run>-<port>.<suffix>`, on the same port as the master (`http://01jx…-5173.192-0-2-10.sslip.io:3100/`). A separate
origin per preview lets single-page apps call their own backend with their own cookies, isolated from VibeMachine and
from each other (SPEC §17.10, decision 47). For that, every name under the suffix has to resolve to the master: a
**wildcard DNS name**.

## Zero setup: sslip.io (default)

Without any setting the suffix is `<master IP with dashes>.sslip.io`, e.g. `192-0-2-10.sslip.io`.
[sslip.io](https://sslip.io) is a public DNS service that answers every name containing an IP address with that
address, so `anything.192-0-2-10.sslip.io` → `192.0.2.10`. Nothing to configure, but:

- the devices you open previews on need internet DNS (a LAN-only network without upstream DNS cannot resolve it);
- some routers drop DNS answers that point at private addresses ("DNS rebinding protection") — then use your own
  domain below or allow `sslip.io` in the router (Fritz!Box: *Home Network → Network → Network Settings → DNS
  rebind protection*, add `sslip.io`; OpenWrt: `list rebind_domain 'sslip.io'` in `/etc/config/dhcp`);
- [nip.io](https://nip.io) works the same way: `vibem config set --global preview.host 192-0-2-10.nip.io`.

The master IP comes from `VIBEM_PUBLIC_HOSTS` (the first IP address in it), else the host of `VIBEM_RUN_MASTER_URL`,
else a LAN interface of the master. Check what it picked:

```sh
vibem preview host               # preview origins: <run>-<port>.192-0-2-10.sslip.io (default)
vibem preview host --check-dns   # resolves a random name under the suffix and compares it with the master IP
```

## Your own wildcard domain

Pick a name, e.g. `preview.vibem.lan`, make `*.preview.vibem.lan` resolve to the master's IP (examples below), then:

```sh
vibem config set --global preview.host preview.vibem.lan
vibem preview host --check-dns
```

(`VIBEM_PREVIEW_HOST` in the master's environment does the same; the config setting wins.) `preview.host: off` turns
preview origins off — previews then open under the sandboxed `/api/v1/preview/<run>/<port>/` path, where static and
server-rendered pages work but SPAs that call their own API do not.

Replace `192.0.2.10` with your master's IP in the examples.

### Router with dnsmasq (OpenWrt, DD-WRT, many others)

```
# /etc/dnsmasq.conf, or OpenWrt: /etc/config/dhcp → config dnsmasq → list address '/preview.vibem.lan/192.0.2.10'
address=/preview.vibem.lan/192.0.2.10
```

`address=/name/ip` covers the name and every subdomain. Restart dnsmasq (`/etc/init.d/dnsmasq restart`).

### Pi-hole

Pi-hole's *Local DNS → DNS Records* page has no wildcards; use a dnsmasq snippet instead:

```sh
echo 'address=/preview.vibem.lan/192.0.2.10' | sudo tee /etc/dnsmasq.d/99-vibem-preview.conf
# Pi-hole v6: enable misc.etc_dnsmasq_d (Settings → All settings → Miscellaneous) so the file is read
pihole restartdns
```

### AdGuard Home

*Filters → DNS rewrites → Add DNS rewrite*: domain `*.preview.vibem.lan`, answer `192.0.2.10`.

### Umbrel

Umbrel has no DNS server of its own. Install **Pi-hole** or **AdGuard Home** from the Umbrel App Store, add the
record there as above, and set that app as the DNS server in your router (or on the devices you preview from).

### VPN clients (WireGuard, Tailscale)

- **WireGuard**: point the client at a DNS server that has the record (`DNS = 192.0.2.2` — your Pi-hole/AdGuard —
  in the client's `[Interface]`), so names resolve the same way remotely.
- **Tailscale**: *DNS → Nameservers → Add nameserver → Custom*, enter the Pi-hole/AdGuard address and restrict it to
  the domain `preview.vibem.lan` (split DNS). With sslip.io instead, use the master's Tailscale IP:
  `vibem config set --global preview.host 100-101-102-103.sslip.io`.

### A single device (testing only)

`/etc/hosts` has no wildcards; add one line per preview (`192.0.2.10 01jx…-5173.preview.vibem.lan`). Fine for one
check, not for daily use.

## Troubleshooting

`vibem preview host --check-dns` (Settings › Preview DNS › *Check DNS* in the UI) says what is wrong:

- *does not resolve*: the wildcard record is missing, or the device's DNS server is not the one with the record;
- *resolves to …, not the master*: the record points at another address (old IP, the router itself);
- the check runs on the master — a phone using another DNS server can still fail; open
  `http://<anything>.<suffix>:3100/` there: VibeMachine answers 404 when the name reaches it.
