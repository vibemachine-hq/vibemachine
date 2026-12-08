/**
 * Preview origin host suffix (SPEC §17.10, decision 47, task 271). Per-run previews live at `<run>-<port>.<suffix>`;
 * the suffix is, in this order: global config `preview.host` (an own wildcard domain, or `off` = sandboxed path mode
 * only), `VIBEM_PREVIEW_HOST`, else the zero-setup default `<master IPv4 with dashes>.sslip.io` — a public wildcard DNS
 * service that answers `*.192-0-2-10.sslip.io` with 192.0.2.10 (nip.io works the same way). The suffix is read
 * per request (re-resolved only when the config version changes), so a config change applies without a restart. `checkDns` resolves a random preview name under the
 * suffix and tells whether it points at the master.
 */
import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { networkInterfaces } from 'node:os';
import { resolveConfig, type ConfigOverrides } from '@vibem/shared';
import type { Repositories } from '../db/index.js';

export type PreviewHostSource = 'config' | 'env' | 'default' | 'off' | 'none';

export interface PreviewHostState {
  /** Current suffix; null = path mode only (`off`, or no master IP found for the default). */
  suffix: string | null;
  source: PreviewHostSource;
  /** The master IPv4 the default suffix was built from (null when another source applies or none was found). */
  master_ip: string | null;
}

/** Resolves a host name to its IPv4 addresses (behind an interface: tests use a fake). */
export type DnsResolver = (host: string) => Promise<string[]>;

export const systemResolver: DnsResolver = async (host) =>
  (await lookup(host, { all: true, family: 4 })).map((a) => a.address);

export interface PreviewDnsCheck extends PreviewHostState {
  /** The name that was resolved (`<random>-1.<suffix>`). */
  host: string | null;
  addresses: string[];
  /** Addresses the name should resolve to (the master's IPv4s). */
  expected: string[];
  ok: boolean;
  message: string;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

/** The master's LAN IPv4: an IP in `VIBEM_PUBLIC_HOSTS`, the host of `VIBEM_RUN_MASTER_URL`, else an interface address. */
export function detectMasterIp(input: {
  publicHosts?: readonly string[];
  runMasterUrl?: string | undefined;
  interfaces?: () => ReturnType<typeof networkInterfaces>;
}): string | null {
  const fromHosts = (input.publicHosts ?? []).find((h) => IPV4.test(h));
  if (fromHosts) return fromHosts;
  try {
    const host = input.runMasterUrl ? new URL(input.runMasterUrl).hostname : '';
    if (IPV4.test(host) && !host.startsWith('127.')) return host;
  } catch {
    // not a URL
  }
  const all = Object.values((input.interfaces ?? networkInterfaces)())
    .flat()
    .filter((a): a is NonNullable<typeof a> => !!a && a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
  // Prefer the usual home/office LAN ranges over container bridges (172.17.0.0/16 is Docker's default bridge).
  return all.find((a) => /^(192\.168|10)\./.test(a)) ?? all.find((a) => !a.startsWith('172.17.')) ?? all[0] ?? null;
}

/** `192.0.2.10` → `192-0-2-10.sslip.io`. */
export const sslipSuffix = (ip: string) => `${ip.replaceAll('.', '-')}.sslip.io`;

export interface PreviewHostOptions {
  repos: { config: Pick<Repositories['config'], 'get' | 'version'> };
  /** `VIBEM_PREVIEW_HOST`. */
  envHost?: string | undefined;
  /** The master IPv4 for the default suffix (memoised by the caller or computed per call). */
  masterIp: () => string | null;
  resolver?: DnsResolver;
}

export class PreviewHost {
  constructor(private readonly opts: PreviewHostOptions) {}

  /** `preview.host` of the config version last read (task 340: resolving the config per request cost ~2 ms). */
  private cached: { version: number | undefined; configured: string | null } | null = null;

  private configured(): string | null {
    const version = this.opts.repos.config.version();
    if (this.cached && this.cached.version === version) return this.cached.configured;
    let configured: string | null = null;
    try {
      const global = this.opts.repos.config.get()?.data as ConfigOverrides | undefined;
      configured = resolveConfig(global ? { global } : {}).config.preview.host;
    } catch {
      // an invalid stored config falls back to the env/default
    }
    this.cached = { version, configured };
    return configured;
  }

  state(): PreviewHostState {
    const configured = this.configured();
    if (configured === 'off') return { suffix: null, source: 'off', master_ip: null };
    if (configured) return { suffix: configured, source: 'config', master_ip: null };
    if (this.opts.envHost) return { suffix: this.opts.envHost, source: 'env', master_ip: null };
    const ip = this.opts.masterIp();
    return ip
      ? { suffix: sslipSuffix(ip), source: 'default', master_ip: ip }
      : { suffix: null, source: 'none', master_ip: null };
  }

  /** The current suffix (null = path mode). */
  suffix(): string | null {
    return this.state().suffix;
  }

  /** Resolves `<random>-1.<suffix>` and compares the answer with the master's IPv4s. */
  async checkDns(): Promise<PreviewDnsCheck> {
    const state = this.state();
    const ip = this.opts.masterIp();
    const expected = ip ? [ip] : [];
    if (!state.suffix) {
      return {
        ...state,
        host: null,
        addresses: [],
        expected,
        ok: false,
        message:
          state.source === 'off'
            ? 'preview origins are off (config preview.host = off): previews use the sandboxed path mode'
            : 'no master IPv4 found for the default sslip.io suffix: set VIBEM_PUBLIC_HOSTS or config preview.host',
      };
    }
    const host = `${randomBytes(13).toString('hex').slice(0, 26)}-1.${state.suffix}`;
    let addresses: string[];
    try {
      addresses = [...new Set(await (this.opts.resolver ?? systemResolver)(host))].sort();
    } catch (err) {
      return {
        ...state,
        host,
        addresses: [],
        expected,
        ok: false,
        message: `${host} does not resolve (${(err as Error).message}): see docs/PREVIEW-DNS.md for a wildcard record`,
      };
    }
    const ok = expected.length === 0 ? addresses.length > 0 : addresses.some((a) => expected.includes(a));
    return {
      ...state,
      host,
      addresses,
      expected,
      ok,
      message: ok
        ? `${host} resolves to ${addresses.join(', ')}${expected.length ? ' (the master)' : ''}: preview origins work`
        : `${host} resolves to ${addresses.join(', ') || 'nothing'}, not the master (${expected.join(', ')}): fix the wildcard record (docs/PREVIEW-DNS.md)`,
    };
  }
}
