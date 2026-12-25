/**
 * Scripts a shell reads from its input (VM-3060): the here-document of `bash <<EOF`, `sudo -i <<EOF`,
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

/** Programs that run the command in their arguments and leave it their input. */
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

/** Whether a shell called with these arguments runs its input: no `-c` and no script file. */
function shellReadsInput(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const v = args[i]!;
    if (STDIN.test(v)) return true;
    if (v === '--') return args[i + 1] === undefined || STDIN.test(args[i + 1]!);
    if (!/^[-+]/.test(v)) return false;
    if (/^(?:[-+][a-zA-Z]*[oO]|--rcfile|--init-file)$/.test(v)) i++;
    if (/^-[a-zA-Z]*c[a-zA-Z]*$/.test(v)) return false;
    if (/^-[a-zA-Z]*s[a-zA-Z]*$/.test(v)) return true;
  }
  return true;
}

/** Whether this simple command runs its input as a shell script. */
function runsInput(words: ShellWord[]): boolean {
  const values = words.map((w) => w.value);
  let at = values.findIndex((v) => !PREFIX.test(v));
  while (at >= 0 && at < values.length) {
    const name = posix.basename(values[at]!);
    const args = values.slice(at + 1);
    if (SHELL.test(name)) return shellReadsInput(args);
    if (name === '.' || name === 'source') return STDIN.test(args[0] ?? '');
    const asUser = name === 'su' || (name === 'runuser' && !args.some((v) => /^(?:-u|--user(?:=.*)?)$/.test(v)));
    if (asUser) return !args.some((v) => /^(?:-[a-zA-Z]*c|--(?:session-)?command(?:=.*)?)$/.test(v));
    const launcher = Object.hasOwn(LAUNCHERS, name) ? LAUNCHERS[name]! : null;
    if (!launcher) return false;
    const options: string[] = [];
    let operands = launcher.operands ?? 0;
    for (at++; at < values.length; at++) {
      const v = values[at]!;
      if (v.startsWith('-')) {
        options.push(v);
        if (launcher.valued?.test(v)) at++;
      } else if (!PREFIX.test(v) && operands-- <= 0) break;
    }
    if (at >= values.length) return launcher.shell?.(options) ?? false;
  }
  return false;
}

/** The text a command gets from a here-document or here-string; null when it gets none. */
function inputOf(c: ShellCommand): string | null {
  // The last redirection of the input wins.
  const r = c.redirects.filter((x) => x.op.startsWith('<') && x.op !== '<&').at(-1);
  if (r?.op === '<<<') return r.target.value;
  return r?.body ?? null;
}

/** The scripts in `script` that a shell reads from its input, those in nested shells and substitutions included. */
export function inputScripts(script: string, depth = 0): string[] {
  if (depth > 4 || !script.includes('<<')) return [];
  const parsed = parseShell(script);
  if (!parsed) return [];
  const out: string[] = [];
  const found = (text: string) => out.push(text, ...inputScripts(text, depth + 1));
  parsed.commands.forEach((c, i) => {
    const input = inputOf(c);
    if (input !== null) {
      // `cat <<EOF | sh`: the text goes on through the pipe.
      let end = i;
      while (parsed.commands[end]?.piped) end++;
      if (parsed.commands.slice(i, end + 1).some((x) => runsInput(x.words))) found(input);
    }
    // Code of a nested shell or `eval`.
    const first = posix.basename(c.words.find((w) => !PREFIX.test(w.value))?.value ?? '');
    if (SHELL.test(first) || first === 'su' || first === 'eval' || Object.hasOwn(LAUNCHERS, first))
      for (const w of c.words) if (/\s/.test(w.value)) out.push(...inputScripts(w.value, depth + 1));
  });
  for (const s of parsed.substitutions) out.push(...inputScripts(s, depth + 1));
  return out;
}
