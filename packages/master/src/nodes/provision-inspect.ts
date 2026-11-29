/**
 * What may run before the owner approved a provisioning plan (task 520): an **allowlist** of inspection commands, so
 * the guard fails closed. Every simple command of a script — inside pipelines, lists, subshells, `sh -c` bodies,
 * command and process substitutions, `find -exec` and `xargs` — must be a known reading tool in a reading form;
 * anything else (an unknown program, a script file, `source`, a shell fed from stdin or a substitution, a dynamic
 * command name, `PATH=`/`LD_PRELOAD=` prefixes) is a change. The denylist in `provision-guard.ts` still judges the
 * allowed tools on top (`>` redirections, `curl -o`, inline interpreter code that writes, `iptables -A` …).
 */
import { parseShell, type ShellWord } from './provision-shell.js';

type Check = (args: ShellWord[], depth: number) => boolean;

const MAX_DEPTH = 4;

/** Whether the whole script only inspects the machine. */
export function inspectsOnly(script: string, depth = 0): boolean {
  if (depth > MAX_DEPTH) return false;
  const parsed = parseShell(script);
  if (!parsed) return false;
  return (
    parsed.commands.every((c) => c.redirects.every(readsOnly) && simpleInspects(c.words, depth)) &&
    parsed.substitutions.every((s) => inspectsOnly(s, depth + 1))
  );
}

/** Output redirections write a file, except to the null device, the standard streams or another descriptor. */
function readsOnly(r: { op: string; target: ShellWord }): boolean {
  if (r.op.startsWith('<') && r.op !== '<>') return true;
  if (r.target.dynamic) return false;
  if (r.op === '>&' || r.op === '<&') return /^(\d+|-)$/.test(r.target.value);
  return /^\/dev\/(null|stdout|stderr|fd\/[12])$/.test(r.target.value);
}

/** Words that open or close a compound command; the command they guard follows. */
const KEYWORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'time']);

/** Variables that change what a later command executes or reads as configuration. */
const UNSAFE_VAR =
  /^(PATH|LD_\w+|BASH_ENV|ENV|BASH_FUNC_\S*|IFS|PS4|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|PYTHON\w*|PERL\w*|RUBY\w*|NODE_\w+|GIT_\w+|GCONV_PATH|LOCPATH|HOSTALIASES|EDITOR|VISUAL|PAGER|SYSTEMD_\w+|LESS\w*|MANPAGER|SSH_ASKPASS|SUDO_ASKPASS|DOCKER_\w+|CURL_HOME|WGETRC|HOME|XDG_\w+)$/;

const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=/;

function simpleInspects(words: ShellWord[], depth: number): boolean {
  let i = 0;
  while (i < words.length && !words[i]!.dynamic && KEYWORDS.has(words[i]!.value)) i++;
  const head = words[i];
  if (head && !head.dynamic && (head.value === 'for' || head.value === 'select')) return true;
  for (; i < words.length; i++) {
    const m = ASSIGNMENT.exec(words[i]!.value);
    if (!m) break;
    if (UNSAFE_VAR.test(m[1]!)) return false;
  }
  return commandInspects(words.slice(i), depth);
}

/** The command name: bare, or in a standard bin directory (`/usr/bin/cat`); other paths are unknown programs. */
function commandName(w: ShellWord): string | null {
  if (w.dynamic) return null;
  const m = /^(?:(?:\/usr)?(?:\/local)?\/s?bin\/)?([\w.+:[\]-]+)$/.exec(w.value);
  if (!m) return null;
  const name = m[1]!;
  if (/^python[23]?(\.\d+)?$/.test(name)) return 'python';
  return name;
}

/** Skips options (and the values of `valued` ones) from `from`; returns the index of the first operand. */
function skipOptions(args: ShellWord[], from: number, valued: Set<string>): number {
  let i = from;
  while (i < args.length) {
    const v = args[i]!.value;
    if (v === '--') return i + 1;
    if (!v.startsWith('-') || v === '-') return i;
    i += valued.has(v) ? 2 : 1;
  }
  return i;
}

/** Wrappers that run the command after their own options; they return the wrapped command, or null to refuse. */
const WRAPPERS: Record<string, (args: ShellWord[]) => ShellWord[] | null> = {
  sudo: (a) => {
    if (a.some((w) => /^(-e|--edit|-\w*e\w*)$/.test(w.value) && !w.value.startsWith('--'))) return null;
    return a.slice(skipOptions(a, 0, new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-U', '-r', '-t', '-T', '-R'])));
  },
  doas: (a) => a.slice(skipOptions(a, 0, new Set(['-u', '-C']))),
  env: (a) => {
    let i = 0;
    for (; i < a.length; i++) {
      const v = a[i]!.value;
      if (/^(-S|--split-string)/.test(v) || /^-\w*S/.test(v)) return null;
      if (v === '-u' || v === '-C' || v === '--unset' || v === '--chdir') i++;
      else if (v === '--') {
        i++;
        break;
      } else if (!v.startsWith('-')) break;
    }
    for (; i < a.length; i++) {
      const m = ASSIGNMENT.exec(a[i]!.value);
      if (!m) break;
      if (UNSAFE_VAR.test(m[1]!)) return null;
    }
    return a.slice(i);
  },
  nice: (a) => a.slice(skipOptions(a, 0, new Set(['-n', '--adjustment']))),
  ionice: (a) => a.slice(skipOptions(a, 0, new Set(['-c', '-n', '--class', '--classdata']))),
  timeout: (a) => {
    const i = skipOptions(a, 0, new Set(['-s', '-k', '--signal', '--kill-after']));
    return a.slice(i + 1);
  },
  nohup: (a) => a,
  time: (a) => a.slice(skipOptions(a, 0, new Set(['-o', '-f']))),
  exec: (a) => a.slice(skipOptions(a, 0, new Set(['-a']))),
  builtin: (a) => a,
  stdbuf: (a) => a.slice(skipOptions(a, 0, new Set(['-i', '-o', '-e']))),
  busybox: (a) => a,
  command: (a) => (a.some((w) => w.value === '-v' || w.value === '-V') ? [] : a.slice(skipOptions(a, 0, new Set()))),
  xargs: (a) => {
    const rest = a.slice(skipOptions(a, 0, new Set(['-I', '-n', '-L', '-P', '-d', '-s', '-a', '-E', '-e'])));
    return rest;
  },
};

function commandInspects(words: ShellWord[], depth: number): boolean {
  if (!words.length) return true;
  const [first, ...rest] = words as [ShellWord, ...ShellWord[]];
  const name = commandName(first);
  if (!name) return false;
  const wrapper = WRAPPERS[name];
  if (wrapper) {
    const inner = wrapper(rest);
    return inner !== null && commandInspects(inner, depth);
  }
  const rule = ALLOW[name];
  if (rule === undefined) return false;
  return rule === true || rule(rest, depth);
}

// --- argument checks ------------------------------------------------------------------------------------------

const vals = (a: ShellWord[]) => a.map((w) => w.value);

/** Operands (non-option words), skipping the values of `valued` options. */
function operands(a: ShellWord[], valued: string[] = []): string[] {
  const set = new Set(valued);
  const out: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (v === '--') {
      out.push(...vals(a.slice(i + 1)));
      break;
    }
    if (v.startsWith('-') && v !== '-') {
      if (set.has(v)) i++;
    } else out.push(v);
  }
  return out;
}

/** Refuses the given options (exact, `--opt=value`, or a short option glued to its value like `-ofile`). */
const without =
  (...flags: string[]): Check =>
  (a) =>
    !a.some((w) =>
      flags.some(
        (f) =>
          w.value === f ||
          w.value.startsWith(`${f}=`) ||
          (/^-\w$/.test(f) && w.value.startsWith(f) && !w.value.startsWith('--')),
      ),
    );

/** The first operand is one of `subs` (or there is none, or only a version/help flag when `bare`). */
const sub =
  (subs: string[], valued: string[] = [], bare = true): Check =>
  (a) => {
    const ops = operands(a, valued);
    if (!ops.length) return bare || a.some((w) => /^(-v|-V|--version|-h|--help)$/.test(w.value));
    return subs.includes(ops[0]!) || subs.some((s) => s.endsWith('*') && ops[0]!.startsWith(s.slice(0, -1)));
  };

const VERSION = /^(-v|-V|--version|-version|-h|--help)$/;
const versionOnly: Check = (a) => a.length > 0 && a.every((w) => VERSION.test(w.value));

/** `sh -c '<script>'`: the script must inspect only. Without `-c` a shell reads a file or stdin: a change. */
const shell: Check = (a, depth) => {
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (v === '-o' || v === '+o') {
      i++;
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(v)) {
      if (v.startsWith('-') && v.includes('c')) {
        const code = a[i + 1];
        return !!code && !code.dynamic && inspectsOnly(code.value, depth + 1);
      }
      continue;
    }
    if (VERSION.test(v)) return a.every((w) => VERSION.test(w.value));
    return false;
  }
  return false;
};

/** Inline interpreter code (`python3 -c`, `node -e`, `perl -ne`) runs (the denylist judges its text); files do not. */
const inline =
  (codeFlags: string[], valued: string[] = []): Check =>
  (a) => {
    for (let i = 0; i < a.length; i++) {
      const v = a[i]!.value;
      if (codeFlags.includes(v)) {
        const code = a[i + 1];
        return !!code && !code.dynamic;
      }
      if (VERSION.test(v) || v === '-VV') return a.every((w) => VERSION.test(w.value) || w.value === '-VV');
      if (valued.includes(v)) i++;
      else if (!v.startsWith('-') || v === '-') return false;
    }
    return false;
  };

const perl: Check = (a) => {
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (/^-[a-zA-Z0-9]+/.test(v) && !v.startsWith('--')) {
      if (/^-M/.test(v) || /^-[ImC]/.test(v)) continue;
      if (/i|x/.test(v.slice(1).split(/[eE]/)[0]!)) return false;
      const e = v.search(/[eE]/);
      if (e > 0) {
        if (e < v.length - 1) return true;
        const code = a[i + 1];
        return !!code && !code.dynamic;
      }
      if (/^-[vV]$/.test(v)) return a.length === 1;
      continue;
    }
    return false;
  }
  return false;
};

/** awk programs that write files or run commands are a change, as are program files (`-f`) and extensions. */
const awk: Check = (a) => {
  let i = 0;
  for (; i < a.length; i++) {
    const v = a[i]!.value;
    if (/^(-f|--file|-i|--include|-l|--load|-E|--exec)/.test(v) && !/^-F/.test(v)) return false;
    if (v === '-F' || v === '-v' || v === '--assign' || v === '--field-separator') i++;
    else if (v === '--') {
      i++;
      break;
    } else if (!v.startsWith('-') || v === '-') break;
  }
  const program = a[i];
  if (!program || program.dynamic) return false;
  return !/\bsystem\s*\(|\|\s*getline|\|&|\bprintf?\b[^;}]*[>|]|@load|\bfflush\b/.test(program.value);
};

/** sed scripts that write (`w`, `s///w`) or execute (`e`, `s///e`), in-place editing and script files are changes. */
const sed: Check = (a) => {
  const scripts: ShellWord[] = [];
  let sawExpr = false;
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (v.startsWith('--in-place') || v === '--file' || v.startsWith('--file=')) return false;
    if (/^-[a-zA-Z]+/.test(v) && !v.startsWith('--')) {
      const flags = v.slice(1);
      if (/[if]/.test(flags.split('e')[0]!)) return false;
      if (flags.includes('e')) {
        sawExpr = true;
        const rest = flags.slice(flags.indexOf('e') + 1);
        if (rest) scripts.push({ value: rest, dynamic: a[i]!.dynamic, quoted: true });
        else if (a[i + 1]) scripts.push(a[++i]!);
      }
      continue;
    }
    if (v === '--expression') {
      sawExpr = true;
      if (a[i + 1]) scripts.push(a[++i]!);
      continue;
    }
    if (v.startsWith('--expression=')) {
      sawExpr = true;
      scripts.push({ ...a[i]!, value: v.slice(13) });
      continue;
    }
    if (v.startsWith('-') && v !== '-') continue;
    if (!sawExpr) {
      scripts.push(a[i]!);
      sawExpr = true;
    }
  }
  return (
    scripts.length > 0 &&
    scripts.every(
      (s) =>
        !s.dynamic &&
        !/(^|[;{}\n])\s*(\d+|\$|\/[^/]*\/)?(,\s*(\d+|\$|\/[^/]*\/))?\s*!?\s*[ewW](\s|$|;)/.test(s.value) &&
        !/(^|[;{}\n\s])s(.)(?:\\.|(?!\2).)*\2(?:\\.|(?!\2).)*\2[gpiImM0-9]*[ewW]/.test(s.value),
    )
  );
};

/** `find` without `-delete`/`-fprint`; `-exec` commands must inspect too. */
const find: Check = (a, depth) => {
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (/^-(delete|fprint|fprint0|fprintf|fls)$/.test(v)) return false;
    if (/^-(exec|execdir|ok|okdir)$/.test(v)) {
      const cmd: ShellWord[] = [];
      for (i++; i < a.length && a[i]!.value !== ';' && a[i]!.value !== '+'; i++) cmd.push(a[i]!);
      if (!commandInspects(cmd, depth)) return false;
    }
  }
  return true;
};

const systemctl = sub(
  [
    'status',
    'show',
    'cat',
    'is-active',
    'is-enabled',
    'is-failed',
    'is-system-running',
    'list-units',
    'list-unit-files',
    'list-timers',
    'list-sockets',
    'list-dependencies',
    'list-jobs',
    'list-machines',
    'list-paths',
    'get-default',
    'show-environment',
    'help',
  ],
  ['-t', '--type', '-p', '--property', '--state', '-n', '--lines', '-o', '--output'],
);

const DOCKER_VALUED = [
  '-H',
  '--host',
  '-c',
  '--context',
  '--config',
  '-l',
  '--log-level',
  '-f',
  '--file',
  '-p',
  '--project-name',
  '--project-directory',
  '--env-file',
  '--profile',
  '--format',
  '--filter',
  '-n',
  '--tail',
  '--since',
  '--until',
];
const DOCKER_TOP = [
  'ps',
  'images',
  'info',
  'version',
  'inspect',
  'logs',
  'stats',
  'top',
  'port',
  'diff',
  'history',
  'events',
  'search',
];
const DOCKER_GROUPS = [
  'image',
  'container',
  'network',
  'volume',
  'system',
  'context',
  'buildx',
  'compose',
  'plugin',
  'builder',
  'manifest',
];
const DOCKER_GROUP_READ = [
  'ls',
  'list',
  'inspect',
  'df',
  'info',
  'ps',
  'version',
  'show',
  'logs',
  'top',
  'config',
  'history',
  'images',
];
const docker: Check = (a) => {
  const ops = operands(a, DOCKER_VALUED);
  if (!ops.length) return versionOnly(a, 0);
  if (DOCKER_TOP.includes(ops[0]!)) return true;
  return DOCKER_GROUPS.includes(ops[0]!) && (ops[1] === undefined || DOCKER_GROUP_READ.includes(ops[1]));
};

const dpkg: Check = (a) => {
  const read =
    /^(-l|-s|-L|-S|-p|-c|-I|-C|-V|--list|--status|--listfiles|--search|--print-avail|--contents|--info|--audit|--verify|--print-architecture|--print-foreign-architectures|--get-selections|--version|--compare-versions|--help)$/;
  const opts = a.filter((w) => w.value.startsWith('-'));
  return opts.length > 0 && opts.every((w) => read.test(w.value) || /^-[lsLSp]+$/.test(w.value));
};

const rpm: Check = (a) =>
  a.some((w) => /^(-q\w*|--query|--version)$/.test(w.value)) &&
  !a.some((w) =>
    /^(-[iUFe]\w*|--(install|upgrade|freshen|erase|import|setperms|setugids|restore|rebuilddb|initdb|eval|pipe))$/.test(
      w.value,
    ),
  );

/** `tar` only listing (`-t`/`--list`), never running helper programs. */
const tar: Check = (a) => {
  const first = a[0]?.value ?? '';
  const bundle = first.startsWith('--') ? '' : first.replace(/^-/, '');
  const listing = /^[a-zA-Z]+$/.test(bundle) && bundle.includes('t') && !/[cxruAd]/.test(bundle);
  return (
    (listing || a.some((w) => w.value === '--list' || w.value === '-t')) &&
    !a.some((w) =>
      /^(--extract|--get|--create|--append|--update|--delete|--to-command|--use-compress-program|-I|--checkpoint-action|--info-script|--new-volume-script|-F|--rsh-command|-x|-c|-r|-u)/.test(
        w.value,
      ),
    )
  );
};

const curl = (a: ShellWord[]) =>
  !a.some(
    (w) =>
      /^--(output|output-dir|remote-name|remote-name-all|dump-header|cookie-jar|trace|trace-ascii|stderr|libcurl|config|etag-save|hsts|alt-svc|create-dirs|upload-file)(=|$)/.test(
        w.value,
      ) || /^-[a-zA-Z]*[oODcKT]/.test(w.value),
  );

const ipLike =
  (verbs: string[]): Check =>
  (a) =>
    !a.some((w) => verbs.includes(w.value) || /^-(b|batch|force|n|netns)$/.test(w.value));

const IP_CHANGE = [
  'set',
  'add',
  'del',
  'delete',
  'flush',
  'change',
  'replace',
  'append',
  'exec',
  'attach',
  'detach',
  'restore',
  'save',
  'prepend',
];

const iptables: Check = (a) =>
  a.some((w) => /^(--list|--list-rules|--version|--check|-V|-C|-[a-zA-Z]*[LS][a-zA-Z]*)$/.test(w.value)) &&
  !a.some(
    (w) =>
      /^-[a-zA-Z]*[AIDRFPXNZE]/.test(w.value) ||
      /^--(append|insert|delete|replace|flush|policy|new-chain|delete-chain|zero|rename-chain)/.test(w.value),
  );

/** Files that may be sourced before approval: they only set variables describing the system. */
const SOURCEABLE = new Set(['/etc/os-release', '/usr/lib/os-release', '/etc/lsb-release']);
const source: Check = (a) => a.length >= 1 && !a[0]!.dynamic && SOURCEABLE.has(a[0]!.value);

const safeDeclare: Check = (a) =>
  a.every((w) => {
    const m = /^([A-Za-z_]\w*)/.exec(w.value);
    return w.value.startsWith('-') || (!!m && !UNSAFE_VAR.test(m[1]!));
  });

const ethtool: Check = (a) =>
  a
    .filter((w) => w.value.startsWith('-'))
    .every((w) =>
      /^(-[ikgacSTPmlde]|-I|--driver|--statistics|--phy-statistics|--show-\S+|--module-info|--register-dump|--eeprom-dump|--json|--include-statistics|--version|-h|--help)$/.test(
        w.value,
      ),
    );

/** The allowlist: `true` = always inspection (denylist still applies), else the reading forms only. */
const ALLOW: Record<string, true | Check> = {
  // Builtins and plumbing.
  ':': true,
  true: true,
  false: true,
  test: true,
  '[': true,
  '[[': true,
  echo: true,
  printf: true,
  cd: true,
  pushd: true,
  popd: true,
  pwd: true,
  set: true,
  unset: true,
  read: true,
  exit: true,
  return: true,
  shift: true,
  wait: true,
  ulimit: true,
  umask: true,
  sleep: true,
  seq: true,
  export: safeDeclare,
  local: safeDeclare,
  declare: safeDeclare,
  typeset: safeDeclare,
  readonly: safeDeclare,
  '.': source,
  source,
  // Text and files (reading).
  cat: true,
  tac: true,
  nl: true,
  head: true,
  tail: true,
  wc: true,
  cut: true,
  tr: true,
  paste: true,
  fold: true,
  column: true,
  comm: true,
  join: true,
  expand: true,
  rev: true,
  grep: true,
  egrep: true,
  fgrep: true,
  zgrep: true,
  zcat: true,
  xzcat: true,
  bzcat: true,
  zstdcat: true,
  rg: without('--pre'),
  sort: without('-o', '--output'),
  uniq: (a) => operands(a, ['-f', '-s', '-w']).length <= 1,
  diff: true,
  cmp: true,
  ls: true,
  tree: without('-o'),
  stat: true,
  file: without('-C', '--compile'),
  readlink: true,
  realpath: true,
  basename: true,
  dirname: true,
  namei: true,
  getfacl: true,
  lsattr: true,
  du: true,
  df: true,
  md5sum: true,
  sha1sum: true,
  sha256sum: true,
  sha512sum: true,
  b2sum: true,
  cksum: true,
  base64: true,
  od: true,
  hexdump: true,
  strings: true,
  xxd: without('-r', '-revert'),
  jq: true,
  awk,
  gawk: awk,
  mawk: awk,
  sed,
  find,
  tar,
  // System and hardware.
  id: true,
  whoami: true,
  groups: true,
  getent: true,
  uname: true,
  uptime: true,
  hostname: (a) => operands(a).length === 0 && !a.some((w) => /^(-F|--file|-b|--boot)$/.test(w.value)),
  date: (a) => operands(a).every((o) => o.startsWith('+')) && without('-s', '--set')(a, 0),
  nproc: true,
  arch: true,
  getconf: true,
  printenv: true,
  which: true,
  type: true,
  whereis: true,
  free: true,
  vmstat: true,
  iostat: true,
  mpstat: true,
  ps: true,
  pgrep: true,
  pidof: true,
  top: true,
  lsof: true,
  last: true,
  lastlog: true,
  who: true,
  w: true,
  lscpu: true,
  lspci: true,
  lsusb: true,
  lsmod: true,
  lshw: true,
  modinfo: true,
  dmidecode: without('--dump-bin'),
  sensors: true,
  lsb_release: true,
  'systemd-detect-virt': true,
  'systemd-analyze': (a) => !operands(a).some((o) => o.startsWith('set-')),
  'kvm-ok': true,
  'virt-host-validate': true,
  lsinitramfs: true,
  getenforce: true,
  sestatus: true,
  'aa-status': true,
  journalctl: without(
    '--vacuum-size',
    '--vacuum-time',
    '--vacuum-files',
    '--rotate',
    '--flush',
    '--relinquish-var',
    '--smart-relinquish-var',
    '--sync',
    '--setup-keys',
    '--update-catalog',
  ),
  dmesg: without(
    '-C',
    '--clear',
    '-c',
    '--read-clear',
    '-D',
    '--console-off',
    '-E',
    '--console-on',
    '-n',
    '--console-level',
  ),
  'nvidia-smi': (a) =>
    without(
      '-pm',
      '--persistence-mode',
      '-r',
      '--gpu-reset',
      '-pl',
      '--power-limit',
      '-ac',
      '--applications-clocks',
      '-rac',
      '-c',
      '--compute-mode',
      '-e',
      '--ecc-config',
      '-mig',
      '--multi-instance-gpu',
      '-lgc',
      '-rgc',
      '-lmc',
      '-rmc',
      '-am',
      '-caa',
      '-acp',
      '-cc',
      '-f',
      '--filename',
    )(a, 0) &&
    ['topo', undefined].includes(operands(a, ['-i', '--id', '-d', '--display', '--format', '-l', '--loop', '-lms'])[0]),
  vcgencmd: (a) =>
    /^(measure_\w+|get_\w+|version|codec_enabled|otp_dump|bootloader_version|pmicrd|read_ring_osc|commands|mem_oom|mem_reloc_stats)$/.test(
      a[0]?.value ?? '',
    ),
  timedatectl: sub(['status', 'show', 'list-timezones', 'timesync-status', 'show-timesync']),
  hostnamectl: (a) => {
    const ops = operands(a);
    return (
      ops.length === 0 ||
      ops[0] === 'status' ||
      (ops.length === 1 && ['hostname', 'icon-name', 'chassis', 'deployment', 'location'].includes(ops[0]!))
    );
  },
  localectl: sub(['status', 'list-*']),
  loginctl: sub(['list-*', 'show-*', 'session-status', 'user-status', 'seat-status']),
  systemctl,
  service: (a) => a.some((w) => w.value === '--status-all') || (a.length === 2 && a[1]!.value === 'status'),
  sysctl: (a) =>
    !a.some(
      (w) => /^(-w|--write|-p|--load|--system)/.test(w.value) || (!w.value.startsWith('-') && w.value.includes('=')),
    ),
  modprobe: (a) =>
    a.some((w) => /^(-n|--dry-run|--show-depends|-D|-c|--showconfig|--show-config|-R|--resolve-alias)$/.test(w.value)),
  // Disks.
  lsblk: true,
  blkid: true,
  findmnt: true,
  lvs: true,
  vgs: true,
  pvs: true,
  lvdisplay: true,
  vgdisplay: true,
  pvdisplay: true,
  fdisk: (a) => a.some((w) => /^(-l|--list|-x|--list-details)$/.test(w.value)),
  parted: (a) =>
    a.some((w) => /^(-l|--list)$/.test(w.value)) ||
    (a.some((w) => w.value === 'print') &&
      !a.some((w) =>
        /^(mklabel|mktable|mkpart|mkfs|rm|resizepart|resize|name|set|toggle|rescue|cp|move|disk_set|disk_toggle)$/.test(
          w.value,
        ),
      )),
  mount: (a) => a.every((w, i) => /^(-l|--list|-t)$/.test(w.value) || a[i - 1]?.value === '-t'),
  losetup: (a) => a.every((w) => /^(-l|--list|-a|--all|-J|--json|-n|--noheadings|--raw)$/.test(w.value)),
  swapon: (a) => a.length > 0 && a.every((w) => /^(--show\S*|-s|--summary|--noheadings|--bytes|--raw)$/.test(w.value)),
  zramctl: (a) =>
    operands(a, ['-o', '--output']).length === 0 &&
    !a.some((w) => /^(-f|--find|-r|--reset|-s|--size|-a|--algorithm|-t|--streams)$/.test(w.value)),
  mdadm: (a) => a.some((w) => /^(--detail|-D|--examine|-E|--query|-Q|--detail-platform)$/.test(w.value)),
  smartctl: without(
    '-t',
    '--test',
    '-s',
    '--smart',
    '-o',
    '--offlineauto',
    '-S',
    '--saveauto',
    '-X',
    '--abort',
    '--set',
  ),
  nvme: sub(
    ['list', 'smart-log', 'id-ctrl', 'id-ns', 'list-subsys', 'version', 'error-log', 'fw-log', 'list-ns'],
    [],
    false,
  ),
  hdparm: (a) => a.filter((w) => w.value.startsWith('-')).every((w) => /^-[Iig]$/.test(w.value)),
  zpool: sub(['status', 'list', 'iostat', 'get', 'history', 'version'], [], false),
  zfs: sub(['list', 'get', 'version'], [], false),
  btrfs: (a) => {
    const [g, s] = operands(a);
    return (
      g === 'version' ||
      (!!g && /^(filesystem|fi|device|dev|subvolume|sub)$/.test(g) && /^(show|df|usage|stats|list)$/.test(s ?? ''))
    );
  },
  // Network (the denylist still judges the changing forms).
  ip: ipLike(IP_CHANGE),
  tc: ipLike(['add', 'del', 'delete', 'change', 'replace', 'link', 'exec']),
  ss: without('-K', '--kill'),
  netstat: true,
  ping: true,
  ping6: true,
  dig: true,
  nslookup: true,
  host: true,
  traceroute: true,
  tracepath: true,
  curl,
  wget: true,
  ethtool,
  resolvectl: sub([
    'status',
    'query',
    'service',
    'statistics',
    'show-cache',
    'show-server-state',
    'monitor',
    'openpgp',
    'tlsa',
  ]),
  networkctl: sub(['list', 'status', 'lldp', 'label']),
  nmcli: (a) =>
    !a.some((w) =>
      /^(up|down|modify|mod|delete|del|add|disconnect|off|on|set|reload|reapply|connect|import|export|clone|edit|load|hostname)$/.test(
        w.value,
      ),
    ),
  iw: (a) => !a.some((w) => /^(set|connect|disconnect|del|add|join|leave)$/.test(w.value)),
  iwconfig: (a) => a.length <= 1,
  rfkill: sub(['list', 'event']),
  iptables,
  ip6tables: iptables,
  'iptables-legacy': iptables,
  'iptables-nft': iptables,
  'iptables-save': without('-f', '--file'),
  'ip6tables-save': without('-f', '--file'),
  'iptables-legacy-save': without('-f', '--file'),
  'iptables-nft-save': without('-f', '--file'),
  nft: sub(['list', 'describe', 'monitor'], [], false),
  ufw: (a) => {
    const ops = operands(a);
    return (
      ['status', 'version', 'show'].includes(ops[0] ?? '') ||
      (ops[0] === 'app' && ['list', 'info'].includes(ops[1] ?? ''))
    );
  },
  'firewall-cmd': (a) => a.every((w) => /^--(list|get|query|state|info|zone|version|help)/.test(w.value)),
  wg: sub(['show', 'showconf']),
  tailscale: sub(['status', 'ip', 'version', 'netcheck', 'whois', 'ping']),
  'zerotier-cli': sub(['info', 'listnetworks', 'listpeers', 'peers', 'status']),
  sshd: (a) => a.some((w) => w.value === '-t' || w.value === '-T'),
  openssl: (a) =>
    ['version', 'x509', 's_client', 'crl', 'verify', 'ciphers', 'dgst'].includes(a[0]?.value ?? '') &&
    without('-out', '-keyout', '-writerand', '-sess_out', '-signature')(a, 0),
  // Packages and tools.
  apt: sub(['list', 'show', 'search', 'policy', 'depends', 'rdepends', 'madison', 'showsrc'], [], false),
  'apt-cache': sub(
    [
      'policy',
      'show',
      'showpkg',
      'showsrc',
      'search',
      'depends',
      'rdepends',
      'madison',
      'stats',
      'pkgnames',
      'dump',
      'unmet',
    ],
    [],
    false,
  ),
  'apt-config': sub(['dump', 'shell'], [], false),
  dpkg,
  'dpkg-query': true,
  rpm,
  dnf: sub(['list', 'info', 'repolist', 'search', 'provides', 'repoquery'], [], false),
  yum: sub(['list', 'info', 'repolist', 'search', 'provides'], [], false),
  snap: sub(['list', 'info', 'version', 'find', 'connections', 'services'], [], false),
  flatpak: sub(['list', 'info', 'remotes'], [], false),
  docker,
  podman: docker,
  nerdctl: docker,
  git: versionOnly,
  nix: versionOnly,
  pip: sub(['list', 'show', 'freeze', 'check'], [], false),
  pip3: sub(['list', 'show', 'freeze', 'check'], [], false),
  crontab: (a) =>
    a.some((w) => w.value === '-l') && a.every((w, i) => /^(-l|-u)$/.test(w.value) || a[i - 1]?.value === '-u'),
  // Shells and interpreters: inline code only.
  sh: shell,
  bash: shell,
  dash: shell,
  zsh: shell,
  ksh: shell,
  ash: shell,
  mksh: shell,
  python: inline(['-c'], ['-W', '-X']),
  node: inline(['-e', '--eval', '-p', '--print']),
  nodejs: inline(['-e', '--eval', '-p', '--print']),
  perl,
  ruby: inline(['-e']),
  php: inline(['-r']),
};
