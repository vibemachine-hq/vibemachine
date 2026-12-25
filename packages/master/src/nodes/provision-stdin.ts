/**
 * Commands behind launchers, shell arguments and literal pipes (VM-3062), and input scripts (VM-3060):
 * the here-document of `bash <<EOF`, `sudo -i <<EOF`,
 * `arch-chroot /mnt <<EOF` or `cat <<EOF | sh`, and the text of `bash <<< '…'`. The guard judges them like the command
 * itself. A here-document of any other program (`cat <<EOF`, `chroot /mnt tee /etc/x <<EOF`) is data.
 */
import { posix } from 'node:path';
import { parseShell, type ShellCommand, type ShellWord } from './provision-shell.js';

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
  env: { valued: /^(?:-[a-zA-Z]*[uC]|--(?:unset|chdir))$/ },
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
  flock: { valued: /^(?:-[wE]|--(?:timeout|wait|conflict-exit-code))$/, operands: 1 },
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
        options.push(v);
        if (launcher.valued?.test(v)) at++;
      } else if (!PREFIX.test(v) && operands-- <= 0) break;
    }
    if (at >= values.length) return { name, args: [], readsInput: stdin && !!launcher.shell?.(options) };
  }
  return { name: '', args: [], readsInput: false };
}

/** The text a command gets from a here-document or here-string; null for a file, undefined without redirection. */
function inputOf(c: ShellCommand): string | null | undefined {
  // The last redirection of the input wins.
  const r = c.redirects.filter((x) => x.op.startsWith('<') && x.op !== '<&').at(-1);
  if (!r) return undefined;
  if (r.op === '<<<') return r.target.value;
  return r.body ?? null;
}

/** Common literal echo and printf forms. Never invoke a shell or expand arbitrary format widths. */
function printed({ name, args }: Invocation): string | null {
  if (name === 'echo') {
    let i = 0;
    while (/^-[neE]+$/.test(args[i] ?? '')) i++;
    return args.slice(i).join(' ');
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
    if (size > 65536) break;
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
  const found = (text: string) => out.push(text, ...nestedScripts(text, depth + 1));
  // Walk back from each shell through its pipeline (e.g. cat <<EOF | tee /tmp/log | sh).
  let feedsShell = false;
  for (const c of parsed.commands.reverse()) {
    const cmd = invocation(c.words);
    if (cmd.body) found(cmd.body);
    feedsShell = !!c.piped && feedsShell;
    if (feedsShell) {
      const text = printed(cmd);
      if (text !== null) {
        found(text);
        feedsShell = false;
      }
    }
    feedsShell ||= cmd.readsInput;
    const input = inputOf(c);
    if (input !== undefined) {
      if (feedsShell && input !== null) found(input);
      feedsShell = false;
    }
  }
  for (const s of parsed.substitutions) out.push(...nestedScripts(s, depth + 1));
  return out;
}
