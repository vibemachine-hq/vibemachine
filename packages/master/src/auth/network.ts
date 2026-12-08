import { BlockList, isIP } from 'node:net';

/**
 * Trusted networks (SPEC §12): requests whose client address is inside one of the `trusted_cidrs` get an owner
 * principal without a password. Entries are CIDRs (`192.0.2.0/24`, `fd00::/8`) or single addresses.
 */

/** Parses one entry into `[address, prefix, family]`, or an error message. */
export function parseCidr(entry: string): { address: string; prefix: number; family: 'ipv4' | 'ipv6' } | string {
  const [addr = '', bits, ...rest] = entry.trim().split('/');
  const version = isIP(addr);
  if (version === 0 || rest.length > 0) return `"${entry}" is not an IP address or CIDR`;
  const max = version === 4 ? 32 : 128;
  const prefix = bits === undefined ? max : Number(bits);
  if (bits !== undefined && (!/^\d{1,3}$/.test(bits) || prefix > max)) {
    return `"${entry}" has an invalid prefix length (0..${max})`;
  }
  return { address: addr, prefix, family: version === 4 ? 'ipv4' : 'ipv6' };
}

/** Validates a list of entries; returns the problems (empty when all are valid). */
export function cidrProblems(entries: readonly string[]): string[] {
  return entries.map(parseCidr).filter((r): r is string => typeof r === 'string');
}

/** Strips the IPv4-mapped IPv6 prefix (`::ffff:192.0.2.5` → `192.0.2.5`) of dual-stack sockets. */
export function normalizeIp(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m ? (m[1] as string) : ip;
}

/**
 * Validates trusted (auto-login) entries: single hosts only (a plain address, /32 or /128). Subnets are refused —
 * owner decision 40, SPEC §12: login is always required except for explicitly listed individual addresses.
 */
export function singleHostProblems(entries: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of entries) {
    const parsed = parseCidr(entry);
    if (typeof parsed === 'string') out.push(parsed);
    else if (parsed.prefix !== (parsed.family === 'ipv4' ? 32 : 128)) {
      out.push(`"${entry}" is a subnet; only single addresses are allowed (/32 or /128) — see SPEC §12`);
    }
  }
  return out;
}

/** Matches client addresses against a fixed set of CIDRs. */
export class TrustedNetworks {
  private readonly list = new BlockList();
  readonly size: number;

  /** Throws on an invalid entry; validate with `cidrProblems` first for friendly errors. */
  constructor(entries: readonly string[]) {
    for (const entry of entries) {
      const parsed = parseCidr(entry);
      if (typeof parsed === 'string') throw new Error(parsed);
      this.list.addSubnet(parsed.address, parsed.prefix, parsed.family);
    }
    this.size = entries.length;
  }

  contains(ip: string | undefined): boolean {
    if (!ip || this.size === 0) return false;
    const addr = normalizeIp(ip);
    const version = isIP(addr);
    if (version === 0) return false;
    return this.list.check(addr, version === 4 ? 'ipv4' : 'ipv6');
  }
}
