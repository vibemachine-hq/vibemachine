/**
 * Commands behind launchers, shell arguments and literal pipes (VM-3062), and input scripts (VM-3060):
 * the here-document of `bash <<EOF`, `sudo -i <<EOF`,
 * `arch-chroot /mnt <<EOF` or `cat <<EOF | sh`, and the text of `bash <<< '…'`. The guard judges them like the command
 * itself, also when the shell stands in a group that is fed (`(bash) <<EOF`, `{ id; bash; } <<EOF`, VM-3063).
 * A here-document of any other program (`cat <<EOF`, `chroot /mnt tee /etc/x <<EOF`) is data.
 */
import { posix } from 'node:path';
import { parseShell, quoteArgv, type ShellUnit, type ShellWord } from './provision-shell.js';

const SHELL = /^(?:ba|da|z|k|a|mk)?sh$/;
const STDIN = /^(?:-|\/dev\/stdin|\/dev\/fd\/0|\/proc\/self\/fd\/0)$/;
const PREFIX = /^(?:[A-Za-z_]\w*\+?=.*|[{}!]|if|then|else|elif|do|while|until)$/s;

interface Launcher {
  /** Options whose value is the next word. */
  valued?: RegExp;
  /** Words before the command: the new root, a duration, a lock file. */
  operands?: number;
  /** Whether it starts a shell when no command is given, by its own options. */
  shell?: (options: string[]) => boolean;
  /** The option whose value is shell code (`flock <file> -c '…'`); group 1 is a value in the same word. */
  code?: RegExp;
  /** Like `code`, for the text it splits into its own arguments, before the words that follow (`env -S 'nice rm' x`). */
  split?: RegExp;
  /** Whether its words, joined by spaces, are shell code (`watch`), by its own options. */
  joins?: (options: string[]) => boolean;
}

const always = () => true;
const CHROOT: Launcher = { valued: /^(?:-[a-zA-Z]*u|--userspec|--groups)$/, operands: 1, shell: always };

/** Programs that run the command in their arguments. */
const LAUNCHERS: Record<string, Launcher> = {
  sudo: {
    valued: /^(?:-[a-zA-Z]*[ugUhpCDRTrt]|--(?:user|group|other-user|host|prompt|chdir|chroot|role|type))$/,
    shell: (o) => o.some((v) => /^(?:-[a-zA-Z]*[is]|--login|--shell)$/.test(v)),
  },
  doas: { valued: /^-[a-zA-Z]*[uC]$/, shell: (o) => o.some((v) => /^-[a-zA-Z]*s$/.test(v)) },
  pkexec: { valued: /^--user$/, shell: always },
  run0: { valued: /^(?:-[ugD]|--(?:user|group|chdir|unit|property|slice|nice|setenv))$/, shell: always },
  runuser: { valued: /^(?:-[ugGsw]|--(?:user|group|supp-group|shell|whitelist-environment))$/ },
  env: { valued: /^(?:-[a-zA-Z]*[uC]|--(?:unset|chdir))$/, split: /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s },
  nice: { valued: /^(?:-n|--adjustment)$/ },
  ionice: { valued: /^(?:-[cn]|--(?:class|classdata))$/ },
  timeout: { valued: /^(?:-[sk]|--(?:signal|kill-after))$/, operands: 1 },
  stdbuf: { valued: /^(?:-[ioe]|--(?:input|output|error))$/ },
  time: { valued: /^(?:-[fo]|--(?:format|output))$/ },
  exec: { valued: /^-[cl]*a$/ },
  xargs: {
    valued: /^(?:-[a-zA-Z]*[adEILnPs]|--(?:arg-file|delimiter|eof|replace|max-lines|max-args|max-procs|max-chars))$/,
  },
  nohup: {},
  setsid: {},
  builtin: {},
  command: {},
  busybox: {},
  flock: { valued: /^(?:-[wE]|--(?:timeout|wait|conflict-exit-code))$/, operands: 1, code: /^(?:-c|--command)()$/ },
  script: {
    valued: /^(?:-[a-zA-Z]*[EIOBTmo]|--(?:echo|log-in|log-out|log-io|log-timing|logging-format|output-limit))$/,
    // The typescript file; a command may follow it.
    operands: 1,
    shell: always,
    code: /^(?:-[aefq]*c|--command(?:=|$))(.*)$/s,
  },
  watch: {
    valued: /^(?:-[a-zA-Z]*[nqs]|--(?:interval|equexit|shotsdir))$/,
    // With -x it runs the words as they are, without a shell.
    joins: (o) => !o.some((v) => /^(?:-[a-zA-Z]*x[a-zA-Z]*|--exec)$/.test(v)),
  },
  chroot: CHROOT,
  'arch-chroot': CHROOT,
  'artix-chroot': CHROOT,
  'manjaro-chroot': CHROOT,
  'systemd-nspawn': {
    valued: /^(?:-[a-zA-Z]*[DMuiESpUL]|--(?:directory|image|machine|user|setenv|slice|property|bind|bind-ro|chdir))$/,
    shell: always,
  },
  'systemd-run': {
    valued: /^(?:-[pEuMH]|--(?:property|setenv|unit|machine|host|uid|gid|slice|working-directory))$/,
    shell: (o) => o.some((v) => /^(?:-[a-zA-Z]*S|--shell)$/.test(v)),
  },
  unshare: { valued: /^(?:-[SGRw]|--(?:setuid|setgid|root|wd))$/, shell: always },
  nsenter: { valued: /^(?:-[tSG]|--(?:target|setuid|setgid))$/, shell: always },
};

/** Only options before a script file can select a command body or standard input. */
function shellSource(args: string[]): string | boolean {
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!;
    if (STDIN.test(v)) return true;
    if (v === '--') return args[i + 1] === undefined || STDIN.test(args[i + 1]!);
    if (!/^[-+]/.test(v)) return false;
    if (/^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(v)) i++;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(v)) return args[i + 1] ?? false;
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(v)) return true;
  }
  return true;
}

interface Invocation {
  name: string;
  args: string[];
  readsInput: boolean;
  body?: string | undefined;
}

/** Find the command before discarding dynamic words: even an unknown root or user occupies a word. */
export function invocation(words: ShellWord[]): Invocation {
  const values = words.map((w) => w.value);
  let at = values.findIndex((v) => !PREFIX.test(v));
  let stdin = true;
  while (at >= 0 && at < values.length) {
    const name = posix.basename(values[at]!);
    const launcher = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name] : undefined;
    if (!launcher || name === 'runuser') {
      const args = values.slice(at + 1);
      const cmd = { name, args, readsInput: false };
      if (SHELL.test(name)) {
        const source = shellSource(args);
        return typeof source === 'string' ? { ...cmd, body: source } : { ...cmd, readsInput: stdin && source };
      }
      if (name === '.' || name === 'source') return { ...cmd, readsInput: stdin && STDIN.test(args[0] ?? '') };
      if (name === 'eval') return { ...cmd, body: args.slice(args[0] === '--' ? 1 : 0).join(' ') };
      if (name === 'trap') {
        // `trap - EXIT` resets a signal, `trap -p` prints: no code.
        const code = args[args[0] === '--' ? 1 : 0];
        return { ...cmd, body: code?.startsWith('-') ? undefined : code };
      }
      if (name === 'su' || (name === 'runuser' && !args.some((v) => /^(?:-u|--user(?:=.*)?)$/.test(v)))) {
        const c = args.findIndex((v) => /^(?:-[a-zA-Z]*c|--(?:session-)?command(?:=.*)?)$/s.test(v));
        const flag = args[c] ?? '';
        return {
          ...cmd,
          readsInput: stdin && c < 0,
          body: c < 0 ? undefined : flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : args[c + 1],
        };
      }
      if (!launcher) return cmd;
    }
    if (name === 'xargs') stdin = false;
    const options: string[] = [];
    let operands = launcher.operands ?? 0;
    for (at++; at < values.length; at++) {
      const v = values[at]!;
      if (v.startsWith('-')) {
        const option = launcher.code?.exec(v) ?? launcher.split?.exec(v);
        if (option) {
          const code = option[1] || values[++at];
          const body = launcher.split ? `${name} ${code ?? ''} ${quoteArgv(values.slice(at + 1))}` : code;
          return { name, args: [], readsInput: false, body };
        }
        options.push(v);
        if (launcher.valued?.test(v)) at++;
      } else if (launcher.joins?.(options)) {
        return { name, args: [], readsInput: false, body: values.slice(at).join(' ') };
      } else if (!PREFIX.test(v) && operands-- <= 0) break;
    }
    if (at >= values.length) return { name, args: [], readsInput: stdin && !!launcher.shell?.(options) };
  }
  return { name: '', args: [], readsInput: false };
}

/** The text a command or group gets from a here-document or here-string; null for a file, undefined without redirection. */
function inputOf(c: ShellUnit): string | null | undefined {
  // The last redirection of the input wins.
  const r = c.redirects.filter((x) => x.op.startsWith('<') && x.op !== '<&').at(-1);
  if (!r) return undefined;
  if (r.op === '<<<') return `${r.target.value}\n`;
  return r.body ?? null;
}

/** The longest text put together from several parts. */
const MAX_TEXT = 65536;
/** Shell words that print nothing themselves: a bare `{` or `then`, assignments, the head of a loop or `case`. */
const SILENT = /^(?:|for|select|case)$/;

/** Common literal echo and printf forms. Never invoke a shell or expand arbitrary format widths. */
function printed({ name, args }: Invocation): string | null {
  if (name === 'echo') {
    let i = 0;
    while (/^-[neE]+$/.test(args[i] ?? '')) i++;
    return args.slice(i).join(' ') + (args.slice(0, i).some((v) => v.includes('n')) ? '' : '\n');
  }
  if (name !== 'printf') return null;
  let i = args[0] === '--' ? 1 : 0;
  const format = (args[i++] ?? '').replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  const chunks: string[] = [];
  let size = 0;
  do {
    const before = i;
    const chunk = format.replace(/%[%s]/g, (spec) => (spec === '%%' ? '%' : (args[i++] ?? '')));
    size += chunk.length;
    // Reusing a long format for many short arguments can multiply the input size.
    if (size > MAX_TEXT) break;
    chunks.push(chunk);
    if (before === i) break;
  } while (i < args.length);
  return chunks.join('');
}

/** Scripts passed as command arguments or fed to a shell, including inside substitutions. */
export function nestedScripts(script: string, depth = 0): string[] {
  if (depth > 4) return [];
  const parsed = parseShell(script);
  if (!parsed) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const found = (text: string | null | undefined) => {
    if (!text || seen.has(text)) return;
    seen.add(text);
    out.push(text, ...nestedScripts(text, depth + 1));
  };
  /** Follows known text through units that read `input`; the text they print, null when unknown. */
  const follow = (units: ShellUnit[], input: string | null): string | null => {
    const texts: string[] = [];
    // What the pipe before a unit carries; undefined without one.
    let pipe: string | null | undefined;
    for (const unit of units) {
      const own = inputOf(unit);
      const text = own !== undefined ? own : pipe !== undefined ? pipe : input;
      let output: string | null;
      if ('units' in unit) output = follow(unit.units, text);
      else {
        const cmd = invocation(unit.words);
        found(cmd.body);
        if (cmd.readsInput) found(text);
        // Other programs count as passing their input on (cat <<EOF | tee /tmp/log | sh).
        output = SILENT.test(cmd.name) ? null : (printed(cmd) ?? text);
      }
      pipe = unit.piped ? output : undefined;
      if (!unit.piped && output !== null) texts.push(output);
    }
    return texts.length > 1 ? texts.join('').slice(0, MAX_TEXT) : (texts[0] ?? null);
  };
  follow(parsed.units, null);
  for (const s of parsed.substitutions) out.push(...nestedScripts(s, depth + 1));
  return out;
}
