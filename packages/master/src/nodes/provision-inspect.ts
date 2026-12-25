/**
 * What may run before the owner approved a provisioning plan (task 520): an **allowlist** of inspection commands, so
 * the guard fails closed. Every simple command of a script — inside pipelines, lists, subshells, `sh -c` bodies,
 * command and process substitutions, `find -exec` and `xargs` — must be a known reading tool in a reading form;
 * anything else (an unknown program, a script file, `source`, a shell fed from stdin or a substitution, a dynamic
 * command name, `PATH=`/`LD_PRELOAD=` prefixes) is a change. The denylist in `provision-guard.ts` still judges the
 * allowed tools on top (`>` redirections, `curl -o`, inline interpreter code that writes, `iptables -A` …).
 */
import { parseShell, type ShellWord } from './provision-shell.js';
import { curl, deny, NETWORK_TOOLS, parseOptions, sed, tar, wget, type OptionSpec } from './provision-tools.js';
import { ASSIGNMENT, KEYWORDS, mayHideOption, NO_VARS, scriptVars, type Vars } from './provision-vars.js';

type Check = (args: ShellWord[], depth: number, vars?: Vars) => boolean;

const MAX_DEPTH = 4;

/** Whether the whole script only inspects the machine. */
export function inspectsOnly(script: string, depth = 0, outer: Vars = NO_VARS): boolean {
  if (depth > MAX_DEPTH) return false;
  const parsed = parseShell(script);
  if (!parsed) return false;
  const vars = scriptVars(parsed.commands, outer);
  return (
    parsed.commands.every((c) => c.redirects.every(readsOnly) && simpleInspects(c.words, depth, vars)) &&
    parsed.substitutions.every((s) => inspectsOnly(s, depth + 1, vars))
  );
}

/** Output redirections write a file, except to the null device, the standard streams or another descriptor. */
function readsOnly(r: { op: string; target: ShellWord }): boolean {
  if (r.op.startsWith('<') && r.op !== '<>') return true;
  if (r.target.dynamic) return false;
  if (r.op === '>&' || r.op === '<&') return /^(\d+|-)$/.test(r.target.value);
  return /^\/dev\/(null|stdout|stderr|fd\/[12])$/.test(r.target.value);
}

/** Variables that change what a later command executes or reads as configuration. */
const UNSAFE_VAR =
  /^(PATH|LD_\w+|BASH_ENV|ENV|BASH_FUNC_\S*|IFS|PS4|SHELLOPTS|BASHOPTS|PROMPT_COMMAND|PYTHON\w*|PERL\w*|RUBY\w*|NODE_\w+|GIT_\w+|GCONV_PATH|LOCPATH|HOSTALIASES|EDITOR|VISUAL|PAGER|SYSTEMD_\w+|LESS\w*|MANPAGER|SSH_ASKPASS|SUDO_ASKPASS|DOCKER_\w+|CURL_HOME|WGETRC|HOME|XDG_\w+)$/;

function simpleInspects(words: ShellWord[], depth: number, vars: Vars): boolean {
  let i = 0;
  while (i < words.length && !words[i]!.dynamic && KEYWORDS.has(words[i]!.value)) i++;
  const head = words[i];
  if (head && !head.dynamic && (head.value === 'for' || head.value === 'select'))
    return !UNSAFE_VAR.test(words[i + 1]?.value ?? '');
  for (; i < words.length; i++) {
    const m = ASSIGNMENT.exec(words[i]!.value);
    if (!m) break;
    if (UNSAFE_VAR.test(m[1]!)) return false;
    // Options kept in a variable (`O='-o /etc/x'; sort $O`) would reach a tool unseen.
    if (/(^|\s)-[\w-]/.test(words[i]!.value.slice(m[0].length))) return false;
  }
  return commandInspects(words.slice(i), depth, vars);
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

/** The command after a wrapper's own options; null (a change) for an option not listed. */
const after =
  (spec: OptionSpec, skip = 0) =>
  (a: ShellWord[]): ShellWord[] | null =>
    parseOptions(a, spec, true)?.operands.slice(skip) ?? null;

/** Wrappers that run the command after their own options; they return the wrapped command, or null to refuse. */
const WRAPPERS: Record<string, (args: ShellWord[]) => ShellWord[] | null> = {
  // Not listed: `-s`/`-i` (a shell reading stdin), `-e` (an editor), `-A` (a helper program).
  sudo: after({
    flags: 'nEHSkKPB',
    valued: 'ugCDTrtp',
    long: ['non-interactive', 'preserve-env', 'set-home', 'stdin', 'reset-timestamp'],
    longValued: ['user', 'group', 'chdir', 'prompt', 'command-timeout'],
  }),
  doas: after({ flags: 'n', valued: 'u' }),
  env: (a) => {
    const rest = after({
      flags: 'i0v',
      valued: 'uC',
      long: ['ignore-environment', 'null', 'debug'],
      longValued: ['unset', 'chdir'],
    })(a);
    if (!rest) return null;
    let i = 0;
    for (; i < rest.length; i++) {
      const m = ASSIGNMENT.exec(rest[i]!.value);
      if (!m) break;
      if (UNSAFE_VAR.test(m[1]!)) return null;
    }
    return rest.slice(i);
  },
  nice: (a) => after({ valued: 'n', longValued: ['adjustment'] })(/^-\d+$/.test(a[0]?.value ?? '') ? a.slice(1) : a),
  ionice: after({ flags: 't', valued: 'cn', long: ['ignore'], longValued: ['class', 'classdata'] }),
  timeout: after(
    {
      flags: 'fpv',
      valued: 'sk',
      long: ['foreground', 'preserve-status', 'verbose'],
      longValued: ['signal', 'kill-after'],
    },
    1,
  ),
  nohup: after({}),
  // Not listed: `-o`/`-a` write a file.
  time: after({ flags: 'pv', valued: 'f', long: ['portability', 'verbose'], longValued: ['format'] }),
  exec: after({ flags: 'cl', valued: 'a' }),
  builtin: after({}),
  stdbuf: after({ valued: 'ioe', longValued: ['input', 'output', 'error'] }),
  busybox: after({}),
  command: after({ flags: 'p' }),
  // Not listed: `-I`/`-i`, whose replacement can land anywhere in the command, `-p` (asks on the terminal).
  xargs: after({
    flags: '0rtx',
    valued: 'nLPdsaE',
    long: ['null', 'no-run-if-empty', 'verbose', 'exit'],
    longValued: ['max-args', 'max-lines', 'max-procs', 'delimiter', 'max-chars', 'arg-file'],
  }),
};

/** Wrappers that only print something, or do nothing, without a command (`xargs` then runs `echo`). */
const BARE = new Set(['env', 'exec', 'xargs']);

/** Calls of a wrapper that only ask about commands or rights and run nothing. */
const ASKS: Record<string, (args: ShellWord[]) => boolean> = {
  command: (a) => /^-p?[vV]$/.test(a[0]?.value ?? ''),
  sudo: (a) => a.length > 0 && a.every((w) => /^(-n?[lvV]+|-n|--list|--validate|--version)$/.test(w.value)),
};

/** Tools that only read whatever arguments they get, so `xargs` may append any. */
const APPEND_SAFE = new Set(
  (
    'cat tac nl head tail wc cut tr grep egrep fgrep zgrep zcat ls stat readlink realpath basename dirname namei ' +
    'getfacl lsattr du df md5sum sha1sum sha256sum sha512sum b2sum cksum base64 od hexdump strings jq echo test [ id ' +
    'getent ps lsusb lspci modinfo dpkg-query'
  ).split(' '),
);

/** Whether the command stays a reading one with any words appended: a safe tool, or a verb that is already fixed. */
function appendSafe(name: string, args: ShellWord[]): boolean {
  if (APPEND_SAFE.has(name)) return true;
  const verb = args[0]?.value ?? '';
  if (name === 'docker' || name === 'podman' || name === 'nerdctl') return DOCKER_TOP.includes(verb);
  return name === 'systemctl' && ['status', 'show', 'cat', 'is-active', 'is-enabled', 'is-failed'].includes(verb);
}

const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'ash', 'mksh']);

/** The arguments a tool may read as options: without its code's own arguments, or files after `--`. */
function optionPart(name: string, args: ShellWord[]): ShellWord[] {
  const upTo = (end: number) => (end < 0 ? args : args.slice(0, end));
  if (name === 'printf' || name === '.' || name === 'source') return args.slice(0, 1);
  if (SHELLS.has(name)) return upTo(args.findIndex((w) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(w.value)));
  if (name === 'python') return upTo(args.findIndex((w) => w.value === '-c'));
  if (/^[gm]?awk$/.test(name)) {
    const program = parseOptions(args, AWK, true)?.operands.length ?? 0;
    return args.slice(0, args.length - program);
  }
  // `export X=$(…)` sets X, whatever the value is.
  if (ALLOW[name] === safeDeclare) return args.filter((w) => !ASSIGNMENT.test(w.value));
  if (['sort', 'file', 'sed', 'zstdcat'].includes(name)) return upTo(args.findIndex((w) => w.value === '--'));
  return args;
}

/** `appended`: `xargs` adds words from its input to this command. */
function commandInspects(words: ShellWord[], depth: number, vars: Vars, appended = false): boolean {
  if (!words.length) return true;
  const [first, ...rest] = words as [ShellWord, ...ShellWord[]];
  const name = commandName(first);
  if (!name) return false;
  const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
  if (wrapper) {
    if (!appended && ASKS[name]?.(rest)) return true;
    const inner = wrapper(rest);
    if (!inner) return false;
    if (rest.slice(0, rest.length - inner.length).some((w) => mayHideOption(w, vars))) return false;
    // Nothing left to run: a shell fed from stdin, or the command comes from what `xargs` appends.
    if (!inner.length) return !appended && BARE.has(name);
    return commandInspects(inner, depth, vars, appended || name === 'xargs');
  }
  if (appended && !appendSafe(name, rest)) return false;
  const rule = Object.hasOwn(ALLOW, name) ? ALLOW[name] : undefined;
  if (rule === undefined) return false;
  if (rule === true) return true;
  // An option the shell puts in at run time (`sort $o`, `curl $(…)`) is one the rule cannot judge.
  if (!appendSafe(name, rest) && optionPart(name, rest).some((w) => mayHideOption(w, vars))) return false;
  return rule(rest, depth, vars);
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

/**
 * Refuses the given options (exact, `--opt=value`, or a short option glued to its value like `-ofile`), for tools with
 * option parsers of their own; tools that read options like getopt use `deny`.
 */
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

const VERSION = /^(-v|-V|--version|-version|-h|--help)$/;
const versionOnly: Check = (a) => a.length > 0 && a.every((w) => VERSION.test(w.value));

/**
 * The verb and what follows it, for tools whose first operand decides: the options before it are read as the tool reads
 * them. Null (a change) for one not in `spec` — its value could be taken for the verb — or a value only known at run time.
 */
function verbs(a: ShellWord[], spec: OptionSpec): ShellWord[] | null {
  const p = parseOptions(a, spec, true);
  return p && p.options.every((o) => !o.value?.dynamic) ? p.operands : null;
}

/** The first operand is one of `subs` (or there is none when `bare`, or only version/help flags). */
const sub =
  (subs: string[], spec: OptionSpec = {}, bare = true): Check =>
  (a) => {
    if (versionOnly(a, 0)) return true;
    const ops = verbs(a, spec);
    if (!ops) return false;
    if (!ops.length) return bare;
    const verb = ops[0]!.value;
    return subs.includes(verb) || subs.some((s) => s.endsWith('*') && verb.startsWith(s.slice(0, -1)));
  };

/** Options the systemd tools share, with those of one tool added (a letter may mean another thing in the next). */
const systemd = (own: OptionSpec = {}): OptionSpec => ({
  flags: `aqlhj${own.flags ?? ''}`,
  valued: `HM${own.valued ?? ''}`,
  long: [
    ...['no-pager', 'no-legend', 'no-ask-password', 'quiet', 'all', 'full', 'value', 'user', 'system'],
    ...(own.long ?? []),
  ],
  longValued: ['host', 'machine', 'json', ...(own.longValued ?? [])],
});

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

const AWK: OptionSpec = {
  flags: 'bcPrnS',
  valued: 'Fv',
  long: ['posix', 'traditional'],
  longValued: ['assign', 'field-separator'],
};

/** awk programs that write files or run commands are a change, as are program files (`-f`) and extensions. */
const awk: Check = (a) => {
  const p = parseOptions(a, AWK, true);
  const program = p?.operands[0];
  if (!program || program.dynamic) return false;
  const writes = /\bsystem\s*\(|\|\s*getline|\|&|\bprintf?\b[^;}]*[>|]|@\s*(load|include)|\bfflush\b/;
  // Without its strings too: a `;` in one would hide the redirection after it. `@name()` calls any function.
  const bare = program.value.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  return !writes.test(program.value) && !writes.test(bare) && !/@\s*\w/.test(bare);
};

/** `find` without `-delete`/`-fprint`; `-exec` commands must inspect too. */
const find: Check = (a, depth, vars = NO_VARS) => {
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (/^-(delete|fprint|fprint0|fprintf|fls)$/.test(v)) return false;
    if (/^-(exec|execdir|ok|okdir)$/.test(v)) {
      const cmd: ShellWord[] = [];
      // `+` ends the command only right after `{}`.
      for (i++; i < a.length && a[i]!.value !== ';'; i++) {
        if (a[i]!.value === '+' && a[i - 1]!.value === '{}') break;
        cmd.push(a[i]!);
      }
      // A file name inside code (`sh -c {}`, `sh -c "cat {}"`) would run as code.
      const code = cmd.some(
        (w, k) => w.value.includes('{}') && (/\s/.test(w.value) || /^-\w*[cer]$/.test(cmd[k - 1]?.value ?? '')),
      );
      if (!cmd.length || code || !commandInspects(cmd, depth, vars)) return false;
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
  systemd({
    flags: 'rfiT',
    valued: 'tpPnos',
    long: ['failed', 'plain', 'recursive', 'reverse', 'after', 'before', 'with-dependencies', 'show-types', 'global'],
    longValued: [
      ...['type', 'property', 'state', 'lines', 'output', 'signal', 'root', 'image', 'job-mode', 'what'],
      ...['legend', 'timestamp'],
    ],
  }),
);

/** Options before the command of docker, podman (`-r`) and nerdctl (`-n`, `-a`). */
const DOCKER_GLOBAL: OptionSpec = {
  flags: 'Dr',
  valued: 'Hclna',
  long: ['debug', 'tls', 'tlsverify', 'remote'],
  longValued: [
    ...['host', 'context', 'log-level', 'tlscacert', 'tlscert', 'tlskey'],
    ...['url', 'connection', 'namespace', 'address'],
  ],
};
/** Options between a group (`compose`, `buildx`) and its command. */
const DOCKER_GROUP: OptionSpec = {
  valued: 'fp',
  long: ['compatibility', 'all-resources'],
  longValued: [
    ...['file', 'project-name', 'project-directory', 'env-file', 'profile', 'ansi', 'progress', 'parallel'],
    'builder',
  ],
};
/** Options of `docker compose config` that only choose what is printed (`-o` and others write files). */
const COMPOSE_CONFIG_OPTION =
  /^(-q|--quiet|--services|--volumes|--images|--profiles|--networks|--models|--variables|--environment|--resolve-image-digests|--no-[\w-]+|--(hash|format|file|project-name|project-directory|env-file|profile|ansi|progress)(=.*)?|-f.*|-p.*)$/;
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
  'history',
  'images',
];
const docker: Check = (a) => {
  if (versionOnly(a, 0)) return true;
  const [top, ...rest] = verbs(a, DOCKER_GLOBAL) ?? [];
  if (!top) return false;
  if (DOCKER_TOP.includes(top.value)) return true;
  if (!DOCKER_GROUPS.includes(top.value)) return false;
  const inner = verbs(rest, DOCKER_GROUP);
  if (!inner) return versionOnly(rest, 0);
  const verb = inner[0]?.value;
  if (verb === 'config') {
    return top.value === 'compose' && rest.every((w) => !/^-./.test(w.value) || COMPOSE_CONFIG_OPTION.test(w.value));
  }
  // `buildx inspect --bootstrap` starts the builder.
  if (rest.some((w) => w.value.startsWith('--bootstrap'))) return false;
  return verb === undefined || DOCKER_GROUP_READ.includes(verb);
};

/** apt and dnf take settings on the command line that name programs or plugins to run: those are a change. */
const aptRead = (subs: string[]): Check => {
  const verb = sub(subs, { flags: 'q', valued: 't', long: ['quiet'], longValued: ['target-release'] }, false);
  const plain = deny({ short: 'oc', valued: 'ta', long: ['option', 'config-file'] });
  return (a, depth) => verb(a, depth) && plain(a);
};
const dnfRead = (subs: string[]): Check => {
  const verb = sub(
    subs,
    {
      flags: 'qvyC',
      long: ['quiet', 'verbose', 'assumeyes', 'assumeno', 'cacheonly'],
      longValued: ['repo', 'repoid', 'enablerepo', 'disablerepo', 'releasever'],
    },
    false,
  );
  const plain = deny({ short: 'c', valued: 'xde', long: ['config', 'setopt', 'installroot'] });
  return (a, depth) => verb(a, depth) && plain(a);
};
/** `--python` runs the interpreter it names, `--log` writes a file. */
const pip: Check = (a, depth) =>
  sub(
    ['list', 'show', 'freeze', 'check'],
    {
      flags: 'qv',
      long: [
        ...['quiet', 'verbose', 'isolated', 'no-input', 'no-color', 'no-cache-dir', 'require-virtualenv'],
        'disable-pip-version-check',
      ],
      longValued: ['proxy', 'timeout', 'retries', 'cache-dir', 'trusted-host', 'cert'],
    },
    false,
  )(a, depth) && deny({ long: ['log', 'python'] })(a);

/** `nvidia-smi` queries; most of its other options set something, and each driver adds some. */
const nvidiaSmi: Check = (a) => {
  for (let i = 0; i < a.length; i++) {
    const v = a[i]!.value;
    if (/^(-i|--id|-d|--display|-l|--loop|-lms|--loop-ms|--format)$/.test(v)) i++;
    else if (v === 'topo') return true;
    else if (
      !/^(-L|--list-gpus|-B|--list-excluded-gpus|-q|--query|-x|--xml-format|--dtd|-u|--unit|-h|--help(-[\w-]+)?|--version|--query-[\w-]+=.*|--(id|display|loop|loop-ms|format)=.*)$/.test(
        v,
      )
    )
      return false;
  }
  return true;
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
    /^(-[iUFeED]\w*|--(install|upgrade|freshen|erase|import|setperms|setugids|restore|rebuilddb|initdb|eval|pipe|define|load|macros|rcfile)(=.*)?)$/.test(
      w.value,
    ),
  );

const iptables: Check = (a) =>
  deny({ short: 'M', valued: 'tsdpiomj', long: ['modprobe'] })(a) &&
  a.some((w) => /^(--list|--list-rules|--version|--check|-V|-C|-[a-zA-Z]*[LS][a-zA-Z]*)$/.test(w.value)) &&
  !a.some((w) => /^-[a-zA-Z]*[AIDRFPXNZE]/.test(w.value) || /^--(a|ins|del|rep|f|pol|new|z|ren)/.test(w.value));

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
  printf: (a) => !a[0]?.value.startsWith('-v'),
  cd: true,
  pushd: true,
  popd: true,
  pwd: true,
  set: true,
  unset: true,
  read: (a) => !a.some((w) => UNSAFE_VAR.test(w.value)),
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
  zstdcat: deny({ short: 'o', valued: 'DTM', long: ['rm', 'output-dir-flat', 'output-dir-mirror'] }),
  rg: without('--pre', '--hostname-bin'),
  sort: deny({ short: 'o', valued: 'kStT', long: ['output', 'compress-program'] }),
  uniq: (a) => operands(a, ['-f', '-s', '-w']).length <= 1,
  diff: true,
  cmp: true,
  ls: true,
  tree: deny({ short: 'oR', valued: 'LPIHT' }),
  stat: true,
  file: deny({ short: 'C', valued: 'mfFeP', long: ['compile'] }),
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
  xxd: (a) => without('-r', '-revert')(a, 0) && operands(a, ['-c', '-g', '-l', '-s', '-o', '-n']).length <= 1,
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
  hostname: (a) => operands(a).length === 0 && deny({ short: 'Fb', long: ['file', 'boot'] })(a),
  date: (a) => operands(a).every((o) => o.startsWith('+')) && deny({ short: 's', valued: 'dfrI', long: ['set'] })(a),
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
  lastlog: deny({ short: 'CS', valued: 'btu', long: ['clear', 'set'] }),
  who: true,
  w: true,
  lscpu: true,
  lspci: true,
  lsusb: true,
  lsmod: true,
  lshw: without('-dump'),
  modinfo: true,
  dmidecode: deny({ long: ['dump-bin'], known: ['dump'] }),
  sensors: deny({ short: 's', valued: 'c', long: ['set'] }),
  lsb_release: true,
  'systemd-detect-virt': true,
  'systemd-analyze': sub(
    [
      'time',
      'blame',
      'critical-chain',
      'plot',
      'dot',
      'dump',
      'unit-paths',
      'calendar',
      'timestamp',
      'timespan',
      'cat-config',
      'verify',
      'security',
    ],
    systemd({ long: ['global'] }),
  ),
  'kvm-ok': true,
  'virt-host-validate': true,
  lsinitramfs: true,
  getenforce: true,
  sestatus: true,
  'aa-status': true,
  journalctl: deny({
    long: [
      'vacuum-size',
      'vacuum-time',
      'vacuum-files',
      'rotate',
      'flush',
      'relinquish-var',
      'smart-relinquish-var',
      'sync',
      'setup-keys',
      'update-catalog',
      'cursor-file',
    ],
    known: ['cursor'],
  }),
  dmesg: deny({
    short: 'CcDEn',
    valued: 'fFlsK',
    long: ['clear', 'read-clear', 'console-off', 'console-on', 'console-level'],
  }),
  'nvidia-smi': nvidiaSmi,
  vcgencmd: (a) =>
    /^(measure_\w+|get_\w+|version|codec_enabled|otp_dump|bootloader_version|pmicrd|read_ring_osc|commands|mem_oom|mem_reloc_stats)$/.test(
      a[0]?.value ?? '',
    ),
  timedatectl: sub(
    ['status', 'show', 'list-timezones', 'timesync-status', 'show-timesync'],
    systemd({ valued: 'pP', long: ['monitor'], longValued: ['property'] }),
  ),
  hostnamectl: (a) => {
    const words = verbs(a, systemd({ long: ['static', 'transient', 'pretty'] }));
    if (!words) return versionOnly(a, 0);
    const ops = vals(words);
    return (
      ops.length === 0 ||
      ops[0] === 'status' ||
      (ops.length === 1 && ['hostname', 'icon-name', 'chassis', 'deployment', 'location'].includes(ops[0]!))
    );
  },
  localectl: sub(['status', 'list-*'], systemd()),
  loginctl: sub(
    ['list-*', 'show-*', 'session-status', 'user-status', 'seat-status'],
    systemd({ valued: 'pPnos', longValued: ['property', 'lines', 'output', 'signal'] }),
  ),
  systemctl,
  service: (a) => (a.length === 1 && a[0]!.value === '--status-all') || (a.length === 2 && a[1]!.value === 'status'),
  sysctl: (a) =>
    deny({ short: 'wpf', valued: 'r', long: ['write', 'load', 'system'] })(a) &&
    !a.some((w) => !w.value.startsWith('-') && (w.dynamic || w.value.includes('='))),
  modprobe: (a) =>
    a.some((w) => /^(-n|--dry-run|--show-depends|-D|-c|--showconfig|--show-config|-R|--resolve-alias)$/.test(w.value)),
  // Disks.
  lsblk: true,
  blkid: deny({ short: 'gw', valued: 'cLUosntOSH', long: ['garbage-collect'] }),
  findmnt: true,
  lvs: true,
  vgs: true,
  pvs: true,
  lvdisplay: true,
  vgdisplay: true,
  pvdisplay: true,
  fdisk: (a) => a.some((w) => /^(-l|--list|-x|--list-details)$/.test(w.value)),
  // parted takes shortened commands (`mkl`), so only what may be printed is listed.
  parted: (a) => {
    const p = parseOptions(a, { flags: 'lmsvh', long: ['list', 'machine', 'script', 'version', 'help'] });
    return (
      !!p &&
      (p.options.some((o) => /^(l|list|v|version|h|help)$/.test(o.name)) || p.operands.length > 1) &&
      p.operands
        .slice(1)
        .every((w) => /^(print|unit|free|devices|list|all|s|B|[kKMGT]i?B|%|chs|cyl|compact|\d+)$/.test(w.value))
    );
  },
  mount: (a) => a.every((w, i) => /^(-l|--list|-t)$/.test(w.value) || a[i - 1]?.value === '-t'),
  losetup: (a) => a.every((w) => /^(-l|--list|-a|--all|-J|--json|-n|--noheadings|--raw)$/.test(w.value)),
  swapon: (a) => a.length > 0 && a.every((w) => /^(--show\S*|-s|--summary|--noheadings|--bytes|--raw)$/.test(w.value)),
  zramctl: (a) =>
    operands(a, ['-o', '--output']).length === 0 &&
    deny({ short: 'frsatp', valued: 'o', long: ['find', 'reset', 'size', 'algorithm', 'streams'] })(a),
  mdadm: (a) => {
    const options = a.filter((w) => w.value.startsWith('-'));
    return (
      options.length > 0 &&
      options.every((w) =>
        /^(-[DEQXsvbY]+|--(detail|examine|query|examine-bitmap|detail-platform|scan|verbose|brief|export|version|help))$/.test(
          w.value,
        ),
      )
    );
  },
  smartctl: (a) =>
    deny({
      short: 'tsoSX',
      valued: 'gqdTbrnflvFPB',
      long: ['test', 'smart', 'offlineauto', 'saveauto', 'abort', 'set'],
    })(a) && !a.some((w) => /(scterc|scttempint),/.test(w.value)),
  nvme: sub(
    ['list', 'smart-log', 'id-ctrl', 'id-ns', 'list-subsys', 'version', 'error-log', 'fw-log', 'list-ns'],
    {},
    false,
  ),
  hdparm: (a) => a.filter((w) => w.value.startsWith('-')).every((w) => /^-[Iig]$/.test(w.value)),
  zpool: sub(['status', 'list', 'iostat', 'get', 'history', 'version'], {}, false),
  zfs: sub(['list', 'get', 'version'], {}, false),
  btrfs: (a) => {
    const [g, s] = operands(a);
    return (
      g === 'version' ||
      (!!g &&
        /^(filesystem|fi|device|dev|subvolume|sub)$/.test(g) &&
        /^(show|df|usage|stats|list)$/.test(s ?? '') &&
        // `device stats -z` resets the counters.
        !a.some((w) => /^(-\w*z|--r)/.test(w.value)))
    );
  },
  // Network (the denylist still judges the changing forms).
  ...NETWORK_TOOLS,
  ss: deny({ short: 'KD', valued: 'fAFN', long: ['kill', 'diag'] }),
  netstat: true,
  ping: true,
  ping6: true,
  dig: true,
  nslookup: true,
  host: true,
  traceroute: true,
  tracepath: true,
  curl,
  wget,
  ethtool,
  resolvectl: sub(
    ['status', 'query', 'service', 'statistics', 'show-cache', 'show-server-state', 'monitor', 'openpgp', 'tlsa'],
    systemd({ valued: 'iptc', longValued: ['interface', 'protocol', 'type', 'class', 'legend'] }),
  ),
  networkctl: sub(
    ['list', 'status', 'lldp', 'label'],
    systemd({ flags: 's', valued: 'n', long: ['stats'], longValued: ['lines'] }),
  ),
  iwconfig: (a) => a.length <= 1,
  rfkill: sub(['list', 'event'], {
    flags: 'Jnr',
    valued: 'o',
    long: ['json', 'noheadings', 'raw', 'output-all'],
    longValued: ['output'],
  }),
  iptables,
  ip6tables: iptables,
  'iptables-legacy': iptables,
  'iptables-nft': iptables,
  'iptables-save': deny({ short: 'fM', valued: 't', long: ['file', 'modprobe'] }),
  'ip6tables-save': deny({ short: 'fM', valued: 't', long: ['file', 'modprobe'] }),
  'iptables-legacy-save': deny({ short: 'fM', valued: 't', long: ['file', 'modprobe'] }),
  'iptables-nft-save': deny({ short: 'fM', valued: 't', long: ['file', 'modprobe'] }),
  // nft joins its arguments: `nft list ruleset \; flush ruleset` is two commands.
  nft: (a) =>
    sub(
      ['list', 'describe', 'monitor'],
      {
        flags: 'caejnNSpuyTst',
        valued: 'I',
        long: [
          'handle',
          'json',
          'stateless',
          'terse',
          'numeric',
          'echo',
          'check',
          'service',
          'reversedns',
          'guid',
          'numeric-priority',
          'numeric-protocol',
          'numeric-time',
        ],
      },
      false,
    )(a, 0) &&
    deny({ short: 'fiD', valued: 'I', long: ['file', 'interactive', 'define'] })(a) &&
    !a.some((w) => w.dynamic || /[;\n]/.test(w.value)),
  ufw: (a) => {
    const ops = operands(a);
    return (
      ['status', 'version', 'show'].includes(ops[0] ?? '') ||
      (ops[0] === 'app' && ['list', 'info'].includes(ops[1] ?? ''))
    );
  },
  'firewall-cmd': (a) => a.every((w) => /^--(list|get|query|state|info|zone|version|help)/.test(w.value)),
  wg: sub(['show', 'showconf']),
  tailscale: sub(['status', 'ip', 'version', 'netcheck', 'whois', 'ping'], { longValued: ['socket'] }),
  'zerotier-cli': sub(['info', 'listnetworks', 'listpeers', 'peers', 'status'], { flags: 'j' }),
  sshd: (a) => a.some((w) => w.value === '-t' || w.value === '-T'),
  openssl: (a) =>
    ['version', 'x509', 's_client', 'crl', 'verify', 'ciphers', 'dgst'].includes(a[0]?.value ?? '') &&
    // openssl takes `--out` like `-out`.
    without(
      '-out',
      '-keyout',
      '-writerand',
      '-sess_out',
      '-signature',
      '-keylogfile',
      '-msgfile',
      '-CAcreateserial',
      '-engine',
    )(
      a.map((w) => ({ ...w, value: w.value.replace(/^--/, '-') })),
      0,
    ),
  // Packages and tools.
  apt: aptRead(['list', 'show', 'search', 'policy', 'depends', 'rdepends', 'madison', 'showsrc']),
  'apt-cache': aptRead([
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
  ]),
  'apt-config': aptRead(['dump', 'shell']),
  dpkg,
  'dpkg-query': true,
  rpm,
  dnf: dnfRead(['list', 'info', 'repolist', 'search', 'provides', 'repoquery']),
  yum: dnfRead(['list', 'info', 'repolist', 'search', 'provides']),
  snap: sub(['list', 'info', 'version', 'find', 'connections', 'services'], {}, false),
  flatpak: sub(['list', 'info', 'remotes'], { flags: 'v', long: ['verbose'] }, false),
  docker,
  podman: docker,
  nerdctl: docker,
  git: versionOnly,
  nix: versionOnly,
  pip,
  pip3: pip,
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

/** Whether a program is on the allowlist at all (in some form). */
export function isReadingTool(name: string): boolean {
  return Object.hasOwn(ALLOW, name);
}
