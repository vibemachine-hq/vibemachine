/**
 * Reading forms of tools whose options or verbs decide whether they change something (part of the inspection allowlist
 * in `provision-inspect.ts`). The checks name what is **allowed**: an option or verb not listed here is a change. Tools
 * accept shortened spellings (`--outp=`, bundled `-uo`, `ip r d`), so options are read as the tools read them and
 * verbs are compared by prefix. The network tools also tell the guard which commands are a `network` danger.
 */
import type { ShellWord } from './provision-shell.js';

type Reads = (args: ShellWord[]) => boolean;

/** Options a tool may get; every other option is refused. Long options must be spelled out. */
export interface OptionSpec {
  /** Short options without a value. */
  flags?: string;
  /** Short options with a value (glued or the next word). */
  valued?: string;
  long?: string[];
  longValued?: string[];
}

export interface ParsedOptions {
  /** Options in order, without dashes; `value` is null for options without one. */
  options: { name: string; value: ShellWord | null }[];
  operands: ShellWord[];
}

/**
 * Reads options like getopt. With `leading` it stops at the first operand (wrappers: the rest is the command). Returns
 * null for an option outside `spec`.
 */
export function parseOptions(args: ShellWord[], spec: OptionSpec, leading = false): ParsedOptions | null {
  const options: ParsedOptions['options'] = [];
  const operands: ShellWord[] = [];
  for (let i = 0; i < args.length; i++) {
    const w = args[i]!;
    const v = w.value;
    if (v === '--') {
      operands.push(...args.slice(i + 1));
      break;
    }
    if (!v.startsWith('-') || v === '-') {
      if (leading) {
        operands.push(...args.slice(i));
        break;
      }
      operands.push(w);
    } else if (v.startsWith('--')) {
      const eq = v.indexOf('=');
      const name = v.slice(2, eq < 0 ? undefined : eq);
      if (spec.longValued?.includes(name)) {
        const value = eq < 0 ? args[++i] : { ...w, value: v.slice(eq + 1) };
        if (!value) return null;
        options.push({ name, value });
      } else if (spec.long?.includes(name)) options.push({ name, value: null });
      else return null;
    } else {
      for (let j = 1; j < v.length; j++) {
        const name = v[j]!;
        if (spec.valued?.includes(name)) {
          const value = j + 1 < v.length ? { ...w, value: v.slice(j + 1) } : args[++i];
          if (!value) return null;
          options.push({ name, value });
          break;
        }
        if (!spec.flags?.includes(name)) return null;
        options.push({ name, value: null });
      }
    }
  }
  return { options, operands };
}

/**
 * For tools with many harmless options: refuses only the named ones, as getopt sees them — inside a bundle (`-uofile`;
 * `valued` lists the short options whose value ends a bundle) and as any prefix of a long option. `known` are harmless
 * long options that are themselves a prefix of a refused one.
 */
export function deny(spec: { short?: string; valued?: string; long?: string[]; known?: string[] }): Reads {
  return (args) => {
    for (let i = 0; i < args.length; i++) {
      const v = args[i]!.value;
      if (v === '--') return true;
      if (v.startsWith('--')) {
        const name = v.slice(2).split('=')[0]!;
        if (!spec.known?.includes(name) && spec.long?.some((l) => l.startsWith(name))) return false;
      } else if (v.startsWith('-')) {
        for (let j = 1; j < v.length; j++) {
          if (spec.short?.includes(v[j]!)) return false;
          if (spec.valued?.includes(v[j]!)) {
            if (j + 1 === v.length) i++;
            break;
          }
        }
      }
    }
    return true;
  };
}

// --- requests ---------------------------------------------------------------------------------------------------

const READ_METHOD = /^(GET|HEAD|OPTIONS)$/;

const CURL: OptionSpec = {
  flags: 'sSfLkIGivgqjlnNpVhMZ#012346',
  valued: 'AeHubmxXwryYzEUPdo',
  long: (
    'silent show-error fail fail-with-body fail-early location location-trusted insecure head get include verbose ' +
    'compressed http1.0 http1.1 http2 http2-prior-knowledge http3 http3-only ipv4 ipv6 no-buffer no-progress-meter ' +
    'progress-bar globoff tlsv1 tlsv1.0 tlsv1.1 tlsv1.2 tlsv1.3 ssl ssl-reqd retry-connrefused retry-all-errors ' +
    'path-as-is disable netrc parallel proxytunnel cert-status basic digest anyauth no-keepalive tcp-nodelay raw ' +
    'list-only version help'
  ).split(' '),
  longValued: (
    'user-agent referer header user max-time connect-timeout cookie proxy proxy-user request write-out range cacert ' +
    'capath cert cert-type key key-type pass resolve connect-to interface unix-socket abstract-unix-socket retry ' +
    'retry-delay retry-max-time max-redirs noproxy url limit-rate proto proto-redir doh-url oauth2-bearer tls-max ' +
    'ciphers speed-limit speed-time time-cond output url-query data data-urlencode data-raw data-binary data-ascii'
  ).split(' '),
};

/** `curl` only for GET/HEAD, printing to stdout or nowhere: no output, dump, cookie or trace file, no body, no upload. */
export const curl: Reads = (args) => {
  const p = parseOptions(args, CURL);
  if (!p) return false;
  const get = p.options.some((o) => o.name === 'G' || o.name === 'get');
  const urls = [...p.operands];
  for (const { name, value } of p.options) {
    const v = value?.value ?? '';
    if ((name === 'X' || name === 'request') && !READ_METHOD.test(v)) return false;
    // With -G the data becomes the query string.
    if ((name === 'd' || name.startsWith('data')) && !get) return false;
    if ((name === 'H' || name === 'header') && /^\s*(x-(http-)?method|\$)/i.test(v)) return false;
    // `%output{file}` writes a file; `@file` is a format the guard cannot see.
    if ((name === 'w' || name === 'write-out') && /^@|%output/.test(v)) return false;
    // Only to drop the body (`-o /dev/null -w '%{http_code}'`).
    if ((name === 'o' || name === 'output') && v !== '/dev/null' && v !== '-') return false;
    if (name === 'url') urls.push(value!);
  }
  // A scheme the shell fills in (`$s://host`) may be one that sends commands (dict, gopher).
  if (urls.some((u) => u.dynamic && /^[^/]*\$[^/]*:\/\//.test(u.value))) return false;
  return urls.every((u) => !/^[a-z][\w+.-]*:\/\//i.test(u.value) || /^(https?|ftps?|file):/i.test(u.value));
};

const WGET: OptionSpec = {
  flags: 'qvScN46',
  valued: 'OTtUwQ',
  long: (
    'quiet verbose no-verbose server-response no-check-certificate inet4-only inet6-only no-proxy no-cache ' +
    'no-cookies no-hsts content-on-error retry-connrefused https-only'
  ).split(' '),
  longValued: (
    'output-document timeout tries user-agent header connect-timeout read-timeout dns-timeout ca-certificate user ' +
    'password max-redirect method'
  ).split(' '),
};

/** `wget` only when every output document is stdout. */
export const wget: Reads = (args) => {
  const p = parseOptions(
    args.filter((w) => w.value !== '-nv'),
    WGET,
  );
  if (!p) return false;
  const of = (...names: string[]) => p.options.filter((o) => names.includes(o.name)).map((o) => o.value?.value ?? '');
  const outputs = of('O', 'output-document');
  return (
    outputs.length > 0 &&
    outputs.every((o) => o === '-') &&
    of('method').every((m) => READ_METHOD.test(m)) &&
    of('header').every((h) => !/^\s*x-(http-)?method/i.test(h))
  );
};

// --- tar and sed ------------------------------------------------------------------------------------------------

const TAR: OptionSpec = {
  flags: 'tvzjJZapPnsiBRO',
  valued: 'fbCX',
  long: (
    'list verbose gzip gunzip ungzip bzip2 xz zstd lzma lzip lzop auto-compress wildcards no-wildcards full-time ' +
    'numeric-owner utc show-transformed-names block-number totals anchored no-anchored ignore-case null force-local ' +
    'no-recursion absolute-names ignore-zeros'
  ).split(' '),
  longValued: 'file directory exclude exclude-from strip-components occurrence quoting-style warning'.split(' '),
};

/** `tar` only listing (`-t`), with options that neither write nor run a helper program. */
export const tar: Reads = (args) => {
  let rest = args;
  let listing = false;
  const first = args[0]?.value ?? '';
  if (first && !first.startsWith('-')) {
    // Old style (`tar tvf x.tar`): the values follow the bundle as words of their own.
    if (![...first].every((c) => `${TAR.flags}${TAR.valued}`.includes(c))) return false;
    listing = first.includes('t');
    rest = args.slice(1);
  }
  const p = parseOptions(rest, TAR);
  return !!p && (listing || p.options.some((o) => o.name === 't' || o.name === 'list'));
};

const SED: OptionSpec = {
  flags: 'nrEszu',
  valued: 'el',
  long: 'quiet silent regexp-extended separate null-data unbuffered posix sandbox debug version help'.split(' '),
  longValued: ['expression', 'line-length'],
};

export const sed: Reads = (args) => {
  const p = parseOptions(args, SED);
  if (!p) return false;
  if (p.options.some((o) => o.name === 'version' || o.name === 'help')) return true;
  const given = p.options.filter((o) => o.name === 'e' || o.name === 'expression').map((o) => o.value!);
  const scripts = given.length ? given : p.operands.slice(0, 1);
  return scripts.length > 0 && scripts.every((s) => !s.dynamic) && sedReads(scripts.map((s) => s.value).join('\n'));
};

/** Whether every command of a sed script only edits the output; a script it cannot follow does not. */
function sedReads(src: string): boolean {
  let i = 0;
  const skip = (re: RegExp) => {
    re.lastIndex = i;
    const m = re.exec(src);
    if (m) i += m[0].length;
    return m?.[0] ?? '';
  };
  /** Text up to the unescaped delimiter, which is consumed; false when it is missing. */
  const until = (delim: string, regex: boolean): boolean => {
    const from = i;
    for (; i < src.length; i++) {
      if (src[i] === '\\') i++;
      else if (src[i] === delim) {
        // A delimiter inside `[…]` ends the regex for some seds only.
        if (regex && /\[[^\]]*$/.test(src.slice(from, i))) return false;
        i++;
        return true;
      }
    }
    return false;
  };
  /** An optional address; false when it is malformed. */
  const address = (): boolean => {
    const c = src[i];
    if (c === '/' || c === '\\') {
      if (c === '\\') i++;
      const delim = src[i++];
      if (!delim || delim === '\n' || !until(delim, true)) return false;
      skip(/[IM]*/y);
    } else skip(/\$|\d+(\s*~\s*\d+)?|[+~]\d+/y);
    return true;
  };
  for (;;) {
    skip(/[\s;]*/y);
    if (i >= src.length) return true;
    if (!address()) return false;
    skip(/[ \t]*/y);
    if (src[i] === ',') {
      i++;
      skip(/[ \t]*/y);
      if (!address()) return false;
    }
    skip(/[ \t!]*/y);
    const c = src[i++];
    if (c === undefined) return false;
    if (c === '{') continue;
    if (c === '#' || c === 'r' || c === 'R') {
      skip(/[^\n]*/y);
      continue;
    }
    if (c === 'a' || c === 'i' || c === 'c') {
      skip(/(?:\\[\s\S]|[^\\\n])*/y);
      continue;
    }
    if (c === ':' || c === 'b' || c === 't' || c === 'T') skip(/[^\n;}]*/y);
    else if (c === 's' || c === 'y') {
      const delim = src[i++];
      if (!delim || delim === '\n' || delim === '\\') return false;
      if (!until(delim, c === 's') || !until(delim, false)) return false;
      if (c === 's') skip(/[gpiImM0-9]*/y);
    } else if (/[lLqQ]/.test(c)) skip(/[ \t]*\d*/y);
    else if (!/[pPdD=nNgGhHxzF}]/.test(c)) return false;
    skip(/[ \t]*/y);
    if (i < src.length && !/[\n;}#]/.test(src[i]!)) return false;
  }
}

// --- network tools ----------------------------------------------------------------------------------------------

/** Whether `v` is a word or a shortened form of it (`addr` → `address`), at least `min` letters long. */
const short = (v: string | undefined, words: string[], min = 1): boolean =>
  !!v && v.length >= min && words.some((w) => w.startsWith(v));

const values = (args: ShellWord[]) => args.map((w) => w.value);

const IP_OPTION =
  /^--?(4|6|0|B|M|br|brief|s|ss|st|stat|stats|statistics|d|det|details|j|js|json|p|pretty|o|oneline|h|human|human-readable|iec|c|color|c(olor)?=\w+|r|resolve|N|Numeric|t|timestamp|ts|tshort|a|all|V|Version|help)$/;

/** Splits leading `ip` options off; null for one that is not only about the output (`-batch`, `-netns`, `-force`). */
function ipWords(args: ShellWord[]): string[] | null {
  const a = values(args);
  let i = 0;
  for (; a[i]?.startsWith('-'); i++) {
    if (/^--?(f|family)$/.test(a[i]!)) i++;
    else if (!IP_OPTION.test(a[i]!)) return null;
  }
  return a.slice(i);
}

const LISTS = ['show', 'list', 'lst', 'get', 'help'];
/** A reading verb of `ip`, or none. `s` alone is `set` for some objects. */
const ipReads = (verb: string | undefined, sIsShow = false) =>
  verb === undefined || (verb === 's' ? sIsShow : short(verb, LISTS));

export const ip: Reads = (args) => {
  const words = ipWords(args);
  if (!words) return false;
  const [object, verb, third] = words;
  if (object === undefined || short(object, ['help'])) return true;
  if (short(object, ['address', 'route', 'neighbor', 'neighbour']) || short(object, ['rule'], 2))
    return ipReads(verb, true);
  if (short(object, ['monitor'], 2)) return true;
  if (short(object, ['xfrm'])) {
    if (verb === undefined || short(verb, ['monitor', 'help'])) return true;
    return short(verb, ['state', 'policy']) && (ipReads(third) || third === 'count');
  }
  if (object === 'netns') return ipReads(verb) || ['list-id', 'identify', 'pids'].includes(verb!);
  if (object === 'vrf') return ipReads(verb) || ['identify', 'pids'].includes(verb!);
  if (object === 'mptcp') return ipReads(third);
  return (
    (short(object, ['link']) ||
      short(object, ['tunnel', 'tuntap', 'maddress', 'mroute', 'mrule', 'ntable', 'nexthop', 'netconf'], 3) ||
      ['addrlabel', 'macsec', 'token', 'tcp_metrics', 'stats'].includes(object)) &&
    ipReads(verb)
  );
};

export const tc: Reads = (args) => {
  const a = values(args);
  let i = 0;
  while (
    /^--?(s|stat|stats|statistics|d|details|r|raw|p|pretty|g|graph|j|json|i|iec|c|color|V|Version)$/.test(a[i] ?? '')
  )
    i++;
  const [object, verb] = a.slice(i);
  if (object === undefined || short(object, ['help'])) return true;
  if (object.startsWith('-')) return false;
  if (short(object, ['monitor'])) return true;
  return short(object, ['qdisc', 'class', 'filter', 'chain', 'actions']) && (ipReads(verb, true) || verb === 'ls');
};

const NMCLI: OptionSpec = {
  flags: 'tpsovh',
  valued: 'cfgemw',
  long: ['terse', 'pretty', 'show-secrets', 'overview', 'version', 'help'],
  longValued: ['colors', 'fields', 'get-values', 'escape', 'mode', 'wait'],
};

export const nmcli: Reads = (args) => {
  const p = parseOptions(args, NMCLI, true);
  if (!p) return false;
  const [object, verb, third] = values(p.operands);
  if (object === undefined || short(object, ['monitor', 'help'])) return true;
  if (short(object, ['general'])) {
    if (verb === undefined || short(verb, ['status', 'permissions'])) return true;
    return short(verb, ['hostname', 'logging']) && third === undefined;
  }
  if (short(object, ['networking'])) return verb === undefined || short(verb, ['connectivity']);
  if (short(object, ['radio']))
    return verb === undefined || (short(verb, ['all', 'wifi', 'wwan']) && third === undefined);
  if (short(object, ['connection'])) return verb === undefined || short(verb, ['show']) || verb === 'monitor';
  if (short(object, ['device'])) {
    if (verb === undefined || short(verb, ['status', 'show']) || verb === 'monitor') return true;
    return short(verb, ['wifi', 'lldp']) && (third === undefined || short(third, ['list']));
  }
  return false;
};

export const iw: Reads = (args) => {
  let a = values(args);
  if (a[0] === '--debug') a = a.slice(1);
  if (a.length === 1 && /^(--version|help|list|event|features|commands|dev|phy)$/.test(a[0]!)) return true;
  if (a.length === 0) return true;
  if (a[0] === 'reg') return a[1] === 'get';
  if (a[0] === 'event') return true;
  // `dev <name> …`, `phy <name> …` or the bare name.
  const [verb, second] = a.slice(a[0] === 'dev' || a[0] === 'phy' || a[0] === 'wdev' ? 2 : 1);
  if (verb === undefined || ['link', 'info', 'channels', 'get'].includes(verb)) return true;
  if (verb === 'scan') return second === undefined || second === 'dump';
  if (verb === 'reg') return second === 'get';
  return ['station', 'survey', 'mpath', 'mpp'].includes(verb) && ['dump', 'get'].includes(second ?? '');
};

/** Tools whose changing forms can cut remote access. */
export const NETWORK_TOOLS: Record<string, Reads> = { ip, tc, nmcli, iw };

/** Whether a call of a network tool changes addresses, links, routes, rules or connections (or may: a batch file). */
export function changesNetwork(tool: string, args: ShellWord[]): boolean {
  if (NETWORK_TOOLS[tool]!(args)) return false;
  if (tool !== 'ip') return true;
  // Objects that do not carry the machine's own connectivity (namespaces, tuntap devices …) are ordinary changes.
  const object = ipWords(args)?.[0];
  return !object || !['netns', 'vrf', 'tuntap', 'addrlabel', 'macsec', 'token', 'mptcp', 'stats'].includes(object);
}

// --- package managers -------------------------------------------------------------------------------------------

/** Kernel, firmware and driver packages, as a pattern for the start of a package name. */
export const KERNEL_PACKAGES =
  '(linux-image|linux-headers|linux-modules|linux-generic|linux-firmware|kernel(-core|-devel|-modules)?|nvidia-(driver|dkms|open|kernel)\\S*|akmod-nvidia|kmod-nvidia\\S*|raspberrypi-kernel|linux(-lts|-zen)?)\\b';
const KERNEL_PACKAGE = new RegExp(`^${KERNEL_PACKAGES}`);

interface PackageManager {
  /** Verbs that upgrade the whole system, whatever packages they name. */
  system: string[];
  /** Verbs that upgrade the whole system without a package, else only the named ones. */
  upgrade?: string[];
  /** Further verbs that replace the packages they name (`install` and `remove` are patterns of the guard). */
  replace?: string[];
  /** Options with a value in the next word. */
  valued: string[];
  /** Options with which nothing is installed: simulated or only downloaded. */
  dryShort: string;
  dryLong: string[];
}

const APT: PackageManager = {
  system: ['upgrade', 'dist-upgrade', 'full-upgrade', 'safe-upgrade'],
  replace: ['reinstall'],
  valued: ['-o', '-c', '-t', '--option', '--config-file', '--target-release', '--default-release'],
  dryShort: 'sd',
  dryLong: ['simulate', 'just-print', 'dry-run', 'recon', 'no-act', 'download-only'],
};
const DNF: PackageManager = {
  system: ['system-upgrade', 'offline-upgrade'],
  upgrade: 'upgrade update up upgrade-minimal update-minimal distro-sync distrosync dsync'.split(' '),
  replace: ['reinstall', 'downgrade', 'swap'],
  valued: (
    '-x --exclude --excludepkgs -c --config --repo --repoid --enablerepo --disablerepo --setopt --releasever ' +
    '--installroot --advisory --bz --cve --sec-severity --forcearch --comment'
  ).split(' '),
  dryShort: '',
  dryLong: ['assumeno', 'downloadonly'],
};
const ZYPPER: PackageManager = {
  system: ['dist-upgrade', 'dup', 'patch'],
  upgrade: ['update', 'up'],
  valued: ['-r', '--repo', '--from', '-t', '--type', '-R', '--root', '-c', '--config', '--releasever'],
  dryShort: 'Dd',
  dryLong: ['dry-run', 'download-only'],
};
const APK: PackageManager = {
  system: [],
  upgrade: ['upgrade'],
  valued: ['-X', '--repository', '-p', '--root', '--repositories-file', '--keys-dir', '--wait'],
  dryShort: 's',
  dryLong: ['simulate'],
};

/** Options of pacman with a value in the next word. */
const PACMAN_VALUED = (
  '-b --dbpath -r --root --arch --cachedir --color --config --gpgdir --hookdir --logfile --sysroot --ignore ' +
  '--ignoregroup --overwrite --assume-installed --print-format'
).split(' ');

/**
 * Arch's kernels (`linux`, `linux-zen`, Manjaro's `linux612`, a vendor's `linux-…`), their headers and firmware, and
 * the NVIDIA modules; not the user space packages named like them (`linux-api-headers`, `nvidia-utils`).
 */
const PACMAN_KERNEL =
  /^(linux\d*(?!\w)(?!-(api-headers|atm|docs|tools)\b)|nvidia(-\d+xx)?(-(open|lts|dkms))*(?=$|[=<>]|-\d+\.))/;

/**
 * `pacman -Syu`, `-Su docker`, `--sync --sysupgrade`: always the whole system; `-S`, `-U` and `-R` change the packages
 * they name (`core/linux`, a package file). Queries (`-Ss`, `-Si`, …), `-p` and `-w` change nothing.
 */
function pacmanChangesKernel(args: string[]): boolean {
  let short = '';
  const long: string[] = [];
  const packages: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!;
    if (PACMAN_VALUED.includes(v)) i++;
    else if (v.startsWith('--')) long.push(v.slice(2));
    else if (v.startsWith('-')) short += v.slice(1);
    else packages.push(v.replace(/^.*\//, ''));
  }
  const has = (s: string, l: string) => short.includes(s) || long.includes(l);
  if (has('p', 'print') || has('w', 'downloadonly')) return false;
  const sync = has('S', 'sync');
  if (sync && has('u', 'sysupgrade')) return true;
  const queries = has('s', 'search') || has('i', 'info') || has('l', 'list') || has('g', 'groups') || has('c', 'clean');
  // `-s` and `-c` mean `--recursive` and `--cascade` with `-R`.
  const changes = (sync && !queries) || has('U', 'upgrade') || has('R', 'remove');
  return changes && packages.some((p) => PACMAN_KERNEL.test(p));
}

/** Package managers whose upgrades can replace the kernel (pacman has options for verbs: judged on its own). */
const MANAGERS: Record<string, PackageManager | null> = {
  apt: APT,
  'apt-get': APT,
  aptitude: APT,
  dnf: DNF,
  dnf5: DNF,
  yum: DNF,
  microdnf: DNF,
  zypper: ZYPPER,
  apk: APK,
  pacman: null,
};

/** Whether a call of a package manager upgrades the whole system, the kernel with it, or replaces a kernel package. */
export function upgradesKernel(tool: string, words: ShellWord[]): boolean {
  const args = values(words);
  const m = MANAGERS[tool];
  if (!m) return pacmanChangesKernel(args);
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!;
    if (m.valued.includes(v)) i++;
    else if (v.startsWith('--')) {
      if (m.dryLong.includes(v.slice(2))) return false;
    } else if (v.startsWith('-')) {
      // A glued value (`-oDebug::x=1`, `-tstable`) is no bundle of flags.
      if (!m.valued.includes(v.slice(0, 2)) && [...v.slice(1)].some((c) => m.dryShort.includes(c))) return false;
    } else operands.push(v);
  }
  const [verb = '', ...packages] = operands;
  if (m.system.includes(verb)) return true;
  const upgrade = m.upgrade?.includes(verb) ?? false;
  if (upgrade && packages.length === 0) return true;
  return (upgrade || !!m.replace?.includes(verb)) && packages.some((p) => KERNEL_PACKAGE.test(p));
}

/** Tools the guard judges by their words, and which of their calls carry the danger. */
export interface ToolGuard {
  tools: Readonly<Record<string, unknown>>;
  endangers: (tool: string, args: ShellWord[]) => boolean;
}
export const NETWORK_GUARD: ToolGuard = { tools: NETWORK_TOOLS, endangers: changesNetwork };
export const KERNEL_GUARD: ToolGuard = { tools: MANAGERS, endangers: upgradesKernel };
