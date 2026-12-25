/**
 * The master's safety guard for provisioning commands (SPEC §17.36 safety rules, task 509). Best effort by design —
 * the skill keeps the agent to the plan — but it makes the hard rules hold against a careless agent:
 * - before the owner approved the plan, only commands that **inspect** the machine run (`mutatesMachine` false): an
 *   allowlist of reading tools in reading forms (`provision-inspect.ts`, task 520), so anything unknown is a change;
 * - commands that can cut remote access (`network`), touch disks (`disk`) or the kernel/bootloader/drivers (`kernel`)
 *   run only inside a step the owner approved **for that danger**.
 * Reading (cat /etc/ssh/sshd_config, `iptables -L`, `lsblk`, `ip addr`) is never a danger; changing is.
 */
import { posix } from 'node:path';
import type { ProbeCommand, ProvisionDanger } from '@vibem/shared';
import { inspectsOnly, isReadingTool } from './provision-inspect.js';
import { parseShell, quoteArgv, type ShellWord } from './provision-shell.js';
import { inputScripts } from './provision-stdin.js';
import { KERNEL_GUARD, KERNEL_PACKAGES, NETWORK_GUARD, type ToolGuard } from './provision-tools.js';

/** The command as a shell script (argv words quoted). */
function scriptOf(c: ProbeCommand): string {
  return 'argv' in c ? quoteArgv(c.argv) : c.script;
}

/** The command as one text (argv joined; scripts as written). */
export function commandText(c: ProbeCommand): string {
  return 'argv' in c ? c.argv.join(' ') : c.script;
}

/**
 * The text as the guard judges it (task 520): command words written as `/usr/bin/rm`, `"rm"`, `'rm'` or `\\rm` become
 * `rm`, and `//`, `/./` in paths collapse (`/etc//ssh` → `/etc/ssh`), so the name and path patterns cannot be dodged by
 * spelling. Only standard bin directories are stripped: other paths stay, so the danger path patterns still see them.
 */
export function normalizeCommand(text: string): string {
  return text
    .replace(/(?<=[\w.~-])\/(?:\.\/)+/g, '/')
    .replace(/(?<=[\w.~-])\/{2,}/g, '/')
    .replace(new RegExp(`${NAME_POS}(['"])([\\w.+/-]+)\\2(?=\\s|$|[;&|)])`, 'gm'), '$1$3')
    .replace(new RegExp(`${NAME_POS}\\\\(?=[\\w/])`, 'gm'), '$1')
    .replace(new RegExp(`${NAME_POS}(?:\\/usr)?(?:\\/local)?\\/s?bin\\/(?=[\\w.+-]+(?:\\s|$|[;&|)]))`, 'gm'), '$1');
}

/** The command as the guard judges it: normalized, harmless redirections dropped. */
function judged(c: ProbeCommand): string {
  return normalizeCommand(commandText(c)).replace(HARMLESS_REDIRECT, ' ');
}

/** Redirections that write nothing (to /dev/null or another fd). */
const HARMLESS_REDIRECT = /\d?&?>{1,2}\s*(\/dev\/null\b|&\d|&-)/g;

/**
 * Command position: line start or after `;`, `&`, `|`, `(`, a backtick, then environment assignments and wrapper
 * commands (`sudo -E`, `env`, `nice`, `timeout 60`, `nohup`, `exec`, `xargs`).
 */
const CMD =
  '(?:^|[;&|(`])\\s*(?:\\w+=\\S*\\s+)*(?:(?:sudo|env|nohup|nice|timeout|exec|xargs|stdbuf|chroot)(?:\\s+-\\S+)*(?:\\s+\\d+[smh]?)?\\s+(?:\\w+=\\S*\\s+)*)*';

/** Where a command name stands: command position, or after `find -exec`. Captured (group 1). */
const NAME_POS = `(${CMD}|\\s-exec(?:dir)?\\s+)`;

const MUTATING: RegExp[] = [
  // Package managers changing packages.
  /\b(apt|apt-get|aptitude)\s+(-\S+\s+)*(install|remove|purge|upgrade|dist-upgrade|full-upgrade|autoremove|reinstall)\b/,
  /\b(dnf|yum|zypper|microdnf)\s+(-\S+\s+)*(install|in|remove|rm|erase|upgrade|update|up|dist-upgrade|dup|swap|reinstall)\b/,
  /\bpacman\s+(-\S*[SRU]\S*|--sync|--remove|--upgrade)\b/,
  /\bapk\s+(add|del|upgrade)\b/,
  /\b(snap|flatpak)\s+(install|remove|refresh|update|uninstall)\b/,
  /\b(dpkg|rpm)\s+(-\S*[iUePr]\S*|--install|--remove|--purge|--erase)\b/,
  /\bpipx?\s+install\b/,
  /\bnpm\s+(i|install|uninstall|rm)\s+(-\S+\s+)*-g\b|\bnpm\s+-g\s+(i|install)\b/,
  /\bnix-env\s+-[iue]\b|\bnix\s+profile\s+(install|remove|upgrade)\b/,
  // Anything piped into a shell or evaluated (curl … | sh, base64 -d | bash, eval "$(…)"): its text is not inspectable.
  // Sourcing a file (`. /etc/os-release`) is not: it runs what is already on the machine.
  /\|\s*(sudo\s+(-\S+\s+)*)?(ba|z|da|k|a)?sh\b(?!\S)/,
  /(^|[;&|\s(`])eval\s/m,
  // Services, power, users.
  /\bsystemctl\s+(--\S+\s+)*(enable|disable|start|stop|restart|reload|try-restart|mask|unmask|daemon-reload|set-default|isolate|kill|edit|link|preset|reboot|poweroff|halt|suspend|hibernate)\b/,
  /\bservice\s+\S+\s+(start|stop|restart|reload)\b/,
  /(^|[;&|\s(])(reboot|shutdown|poweroff|halt)(\s|$|;)/m,
  new RegExp(
    `${CMD}(useradd|userdel|usermod|adduser|deluser|groupadd|groupdel|groupmod|gpasswd|chpasswd|chsh|visudo|passwd)\\b`,
    'm',
  ),
  /(^|[;&|\s(`])(kill|pkill|killall)\s/m,
  /(^|[;&|\s(`])(mount|umount|losetup|swapon|swapoff)\s+(?!-l\b|--list\b|-a\s*$|--show\b)[^|;&\s]/m,
  // Running a script file (its text is not inspectable): `bash /tmp/setup.sh`, `sh ./install.sh`, `python3 x.py`,
  // `./install.sh`, `~/x.sh`. Inline code (`sh -c`, `python3 -c`, `perl -ne`) is judged by the patterns that look into it.
  new RegExp(`${CMD}(?:ba|z|da|k|a)?sh\\s+(?:-(?![a-zA-Z]*c)[a-zA-Z]+\\s+)*[^-\\s;&|<>()]`, 'm'),
  new RegExp(
    `${CMD}(?:python[23]?(?:\\.\\d+)?|node|perl|ruby|php|deno|bun|tsx|ts-node)\\s+(?:-(?![a-zA-Z]*[ce]\\b)[^\\s;&|]+\\s+)*[^-\\s;&|<>()]`,
    'm',
  ),
  new RegExp(`${CMD}(?:\\.{1,2}|~)\\/\\S`, 'm'),
  new RegExp(`${CMD}\\/\\S+\\.(sh|bash|py|pl|rb|js|mjs|php)(\\s|$|[;&|)])`, 'm'),
  /\b(loginctl\s+enable-linger|timedatectl\s+set-|hostnamectl\s+set-|localectl\s+set-)/,
  // Files.
  /(^|[;&|\s(`'"])(rm|rmdir|mv|cp|ln|mkdir|touch|tee|truncate|chmod|chown|chgrp|install|shred|unlink|chattr|setfacl|sponge|mknod|mkfifo|rsync|ed|ex)\s/m,
  /\bsed\s+(-\S+\s+)*-i/,
  // In-place editors and file-changing forms of otherwise reading tools.
  /\b(perl|ruby)\s+(-\S+\s+)*-[a-zA-HJ-Z0-9]*i/,
  /\bg?awk\s+(-\S+\s+)*-i\s*inplace\b/,
  /\bfind\b[^|;&\n]*\s-(delete|fprint\S*|fls)\b/,
  /\bcrontab\s+(?!-l\b)\S/,
  // Inline interpreter code that writes, deletes or spawns (python3 -c "open('/etc/fstab','w')", node -e "fs.rmSync(…)").
  /\b(python[23]?(\.\d+)?|node|perl|ruby|php)\s+(-\S+\s+)*-[ce]\b[\s\S]*(open\s*\([^)]*['"][wax+]|\.write|writeFile|appendFile|unlink|remove|rmtree|rmSync|rmdir|rename|chmod|chown|mkdir|truncate|symlink|copy|move|system\s*\(|subprocess|popen|exec|spawn|shutil|\bkill\b)/i,
  /\b(tar\s+\S*x|unzip|patch)\b/,
  /\bcurl\b[^|;&\n]*\s(-O\b|--remote-name\b|(-o|--output)\b(?![ =]*(\/dev\/null|-)(\s|$|[;&|)])))/,
  /\bwget\b(?![^|;&\n]*\s-(q?O-|O\s*-))/,
  /\bdd\s+[^|;&\n]*\bof=/,
  // Containers.
  /\b(docker|podman)\s+(run|create|rm|rmi|start|stop|restart|kill|pull|push|build|load|import|exec|update|prune|network\s+(create|rm|connect|disconnect)|volume\s+(create|rm)|system\s+prune|image\s+(rm|prune|pull)|compose\s+\S*\s*(up|down|rm|pull|build|start|stop|restart))\b/,
];

/** Packages remote access depends on (removing one is a `network` danger). */
const ACCESS_PACKAGES =
  '(openssh-server|openssh|ssh|sshd|network-manager|NetworkManager|netplan(\\.io)?|systemd-networkd|ifupdown|dhcpcd5?|isc-dhcp-client|wpasupplicant|tailscale|wireguard(-tools)?)';

/** Paths whose change is a danger, by kind. */
const DANGER_PATHS: Record<ProvisionDanger, RegExp> = {
  network:
    /\/etc\/(ssh|network|netplan|NetworkManager|systemd\/network|resolv\.conf|hosts\.allow|hosts\.deny|pam\.d|wireguard|iptables|nftables\.conf|ufw|firewalld)\b|authorized_keys|\/\.ssh\b/,
  disk: /\/etc\/(fstab|crypttab|mdadm|lvm)\b|\/dev\/(sd|nvme|vd|xvd|hd|mmcblk|md|dm-|mapper)/,
  kernel:
    /\/boot\/|\/etc\/(default\/grub|grub\.d|modprobe\.d|modules-load\.d|modules\b|sysctl|kernel|dracut|mkinitcpio|initramfs-tools)/,
};

/**
 * Concrete danger paths, for globs (`rm -rf /etc/ss*`) and recursive changes of a parent (`rm -rf /etc`), which the
 * path patterns above cannot see. Kept in step with `DANGER_PATHS`.
 */
const DANGER_PATH_LIST: Record<ProvisionDanger, string[]> = {
  network: [
    '/etc/ssh',
    '/etc/network',
    '/etc/netplan',
    '/etc/NetworkManager',
    '/etc/systemd/network',
    '/etc/resolv.conf',
    '/etc/hosts.allow',
    '/etc/hosts.deny',
    '/etc/pam.d',
    '/etc/wireguard',
    '/etc/iptables',
    '/etc/nftables.conf',
    '/etc/ufw',
    '/etc/firewalld',
    '/root/.ssh',
  ],
  disk: [
    '/etc/fstab',
    '/etc/crypttab',
    '/etc/mdadm',
    '/etc/lvm',
    '/dev/sda',
    '/dev/nvme0',
    '/dev/vda',
    '/dev/mmcblk0',
    '/dev/mapper',
  ],
  kernel: [
    '/boot',
    '/etc/default/grub',
    '/etc/grub.d',
    '/etc/modprobe.d',
    '/etc/modules-load.d',
    '/etc/modules',
    '/etc/sysctl.conf',
    '/etc/sysctl.d',
    '/etc/kernel',
    '/etc/initramfs-tools',
  ],
};

/** Tools/subcommands that are a danger by themselves (only their changing forms). */
const DANGER_COMMANDS: Record<ProvisionDanger, RegExp[]> = {
  network: [
    /\bufw\s+(--\S+\s+)*(enable|disable|allow|deny|reject|limit|delete|insert|reset|default|route|reload)\b/,
    /\b(ip6?tables|ebtables|arptables)(-legacy|-nft)?\s+(.*\s)?(-[nvxw]*[AIDRFPXNZE]\b|--(app|ins|del|rep|fl|pol|new|zero|ren))/,
    /\b(ip6?tables|ebtables)-restore\b|\bnft\s+(-\S+\s+)*(add|delete|flush|insert|replace|create|destroy|-f\b)/,
    /\bfirewall-cmd\s+(.*\s)?--(add|rem|set|cha|rel|com|per|pan|new|del|run)/,
    /\bnmcli\s+(-\S+\s+)*(c|con|connection|d|dev|device|r|radio|n|networking|g|general)\s+(up|down|modify|mod|delete|del|add|disconnect|off|set|reload|hostname|reapply|connect)\b/,
    /\bnetplan\s+(apply|try|set|generate)\b|\b(ifdown|ifup|wg-quick|dhclient\s+-r)\b/,
    /\bip\s+(-\S+\s+)*(link|l|addr|address|a|route|r|rule|ru|neigh|n|tunnel|xfrm)\s+(set|add|del|delete|flush|change|replace|append)\b/,
    /\btailscale\s+(down|logout|up|set)\b|\bzerotier-cli\s+(leave|join)\b/,
    /\bsystemctl\s+([^|;&\n]*\s)?(stop|disable|mask|restart|reload|kill|isolate)\s+(.*\s)?\S*(ssh|network|NetworkManager|networkd|resolved|wpa_supplicant|wg-quick|wireguard|tailscale|zerotier|firewalld|ufw|nftables|iptables|netplan|connman|dhcpcd)/,
    /\b(service)\s+\S*(ssh|network|networking|NetworkManager|firewalld|ufw)\S*\s+(stop|restart|reload)\b/,
    /\b(sshd?\s+-[fT]?\s*.*-o|passwd\s+-[ld]|usermod\s+(.*\s)?-[Le])\b/,
    // Killing the daemons remote access depends on.
    /\b(kill|pkill|killall)\s+(-\S+\s+)*(.*\s)?\S*(ssh|network|NetworkManager|networkd|resolved|wpa_supplicant|dhclient|dhcpcd|tailscale|zerotier|wg-quick|connman|systemd-networkd)/,
    /\bkill\s+(-\S+\s+)*(-1|1)\b|\b(pkill|killall)\s+(-\S+\s+)*(-u\s+\S+\s*$|systemd|init)\b/m,
    // Removing what remote access depends on.
    new RegExp(
      `(\\b(remove|purge|erase|autoremove|del|rm|uninstall)|\\s(-R\\S*|-r|-P|-e))\\s+(.*\\s)?${ACCESS_PACKAGES}(\\s|$)`,
      'm',
    ),
    // Traffic control and NIC settings.
    /\btc\s+(-\S+\s+)*(qdisc|class|filter)\s+(add|del|delete|change|replace|link)\b/,
    /\bethtool\s+(.*\s)?(-[sAGKLCNEeuWf]\b|--(change|pause|coalesce|offload|features|set-\S+|reset|flash|change-eeprom|config-nfc|config-ntuple))/,
    /\b(resolvectl|systemd-resolve)\s+(dns|domain|default-route|llmnr|mdns|dnssec|dnsovertls|revert|flush-caches|set-\S+|--set-\S+)\b/,
    /\b(iw|iwconfig)\s+(.*\s)?(set|disconnect|connect|essid|mode)\b|\brfkill\s+(block|unblock)\b/,
  ],
  disk: [
    /\b(mkfs(\.\w+)?|mke2fs|mkswap|wipefs|sfdisk|gdisk|sgdisk|cfdisk|partprobe|pvcreate|pvremove|vgcreate|vgremove|vgextend|lvcreate|lvremove|lvextend|lvresize|lvreduce|resize2fs|xfs_growfs|btrfs\s+(device|filesystem\s+resize)|cryptsetup|mdadm\s+--(create|grow|remove|fail|zero-superblock)|zpool\s+(create|destroy|add|attach)|blkdiscard|badblocks\s+-w)\b/,
    /\bfdisk\s+(?!-l\b)\S/,
    /\bparted\s+(-\S+\s+)*\S+\s+(?!print\b|unit\b)(mklabel|mkpart|rm|resizepart|name|set|toggle|rescue)\b|\bparted\s+(-\S+\s+)*-s\s+\S+\s+(mklabel|mkpart|rm|resizepart)/,
    /\bdd\s+[^|;&\n]*\bof=\/dev\//,
    /(^|[;&|\s(])(u?mount)\s+(-\S+\s+)*\/dev\//m,
    // Remounting or unmounting the root or system filesystems; loop devices.
    /(^|[;&|\s(])mount\s+(.*\s)?-o\s*\S*\b(remount|r?bind|move)\b|(^|[;&|\s(])mount\s+(.*\s)?--(bind|rbind|move)\b/m,
    /(^|[;&|\s(])umount\s+(-\S+\s+)*(\/|\/(boot|usr|var|etc|home|srv|opt|root)\S*|-a|--all)(\s|$|[;&|)])/m,
    /(^|[;&|\s(])losetup\s+(?!-l\b|--list\b|-a\b|--all\b)\S/m,
    /\bswapon\s+\/dev\/|\bswapoff\s+(-a|\/dev\/)/,
  ],
  kernel: [
    /\b(grub-install|grub2-install|update-grub2?|grub2?-mkconfig|grubby|bootctl\s+(install|update|remove|set-default)|efibootmgr\s+(.*\s)?-[cbBoaAnN]|kernel-install|update-initramfs|dracut|mkinitcpio|rpi-eeprom-update|rpi-eeprom-config|flash-kernel)\b/,
    /\b(modprobe\s+(?!-n\b|--dry-run\b)|rmmod|insmod|depmod|dkms\s+(install|remove|build|autoinstall))/,
    /\bsysctl\s+(.*\s)?(-w|-p|--system|--load|\S+=\S+)/,
    new RegExp(`\\b(install|in|add|remove|purge|erase)\\s+(.*\\s)?${KERNEL_PACKAGES}`),
    /\bmokutil\s+--(import|delete|disable-validation|enable-validation)|\bsbctl\s+(enroll-keys|sign)\b/,
  ],
};

/**
 * A redirection into a file. Quoted text is dropped first: a `>` inside quotes is no redirection (awk '$3 > 9'), and a
 * nested `sh -c '… > f'` still trips the patterns below (tee, cp, …) or is refused as a whole by the ones that look
 * into quotes.
 */
function writesFile(cleaned: string): boolean {
  const unquoted = cleaned.replace(/'[^']*'/g, "''").replace(/"(?:[^"\\$`]|\\.)*"/g, '""');
  return /[^<>\d&=-]>{1,2}\s*[^\s&]|^>/m.test(unquoted);
}

/**
 * The bodies of nested shells (`sh -c "…"`, `bash -lc '…'`, `su root -c '…'`), one quote level stripped, so a change
 * inside them is judged like a top-level one (a redirection there is a real write).
 */
function shellBodies(text: string): string[] {
  const out: string[] = [];
  const re = /\b(?:(?:ba|da|z|k|a)?sh|su(?:\s+\S+)*?)\s+(?:-\S+\s+)*-\w*c\s+(?:'([^']*)'|"((?:[^"\\]|\\.)*)")/g;
  for (const m of text.matchAll(re)) out.push(m[1] ?? (m[2] ?? '').replace(/\\(["\\$`])/g, '$1'));
  return out;
}

function changes(cleaned: string, depth = 0): boolean {
  if (writesFile(cleaned) || MUTATING.some((r) => r.test(cleaned))) return true;
  return (
    depth < 3 &&
    shellBodies(cleaned).some((b) => changes(normalizeCommand(b).replace(HARMLESS_REDIRECT, ' '), depth + 1))
  );
}

/** Programs that run another command given in their arguments. */
const LAUNCHERS =
  /^(sudo|doas|env|nice|ionice|timeout|nohup|time|exec|builtin|stdbuf|busybox|command|xargs|su|runuser|pkexec|run0|chroot|(arch|artix|manjaro)-chroot|systemd-nspawn|setsid|unshare|nsenter|watch|systemd-run|flock|eval|trap|(ba|da|z|k|a|mk)?sh)$/;
const SHELL_WORDS = /^([A-Za-z_]\w*\+?=.*|[{}!]|if|then|else|elif|do|while|until)$/s;

/** Whether this simple command runs a tool of the guard in an endangering form, directly or through launchers. */
function runsDanger(guard: ToolGuard, words: ShellWord[], depth: number): boolean {
  let launched = false;
  let option = false;
  for (let i = 0; i < words.length; i++) {
    const v = words[i]!.value;
    const name = posix.basename(v);
    if (Object.hasOwn(guard.tools, name)) return guard.endangers(name, words.slice(i + 1));
    if (LAUNCHERS.test(name)) {
      if (name === 'command' && /^-p?[vV]$/.test(words[i + 1]?.value ?? '')) return false;
      launched = true;
      // The first word after a chroot is the new root, in any spelling (`mnt`, `"$ROOT"`), like an option's value.
      option = name.endsWith('chroot');
    } else if (!launched) {
      if (name === 'find') {
        return words.some(
          (w, k) => k > i && /^-(exec|execdir|ok|okdir)$/.test(w.value) && runsDanger(guard, execOf(words, k), depth),
        );
      }
      if (!SHELL_WORDS.test(v)) return false;
    } else if (/\s/.test(v)) {
      // Code of a nested shell, `eval` or `trap`.
      if (toolDanger(guard, v, depth + 1)) return true;
    } else if (v.startsWith('-')) option = true;
    else if (!SHELL_WORDS.test(v)) {
      // Another program: what follows are its arguments. After an option it may be the option's value (`-u root`).
      if (isReadingTool(name) || !(option || /^\d|^\//.test(v))) return false;
      option = false;
    }
  }
  return false;
}

/** The command of a `find -exec` at `at`. */
function execOf(words: ShellWord[], at: number): ShellWord[] {
  const rest = words.slice(at + 1);
  const end = rest.findIndex((w, k) => w.value === ';' || (w.value === '+' && rest[k - 1]?.value === '{}'));
  return end < 0 ? rest : rest.slice(0, end);
}

/**
 * Whether the script runs a network tool in a changing form, short verbs included (`ip l se`, `nmcli d dis`), or a
 * package manager upgrade that can replace the kernel (`apt-get dist-upgrade`, VM-3040): judged on the words the shell sees, so text that only mentions such a command (`echo`, `grep`) does not count.
 */
function toolDanger(guard: ToolGuard, script: string, depth = 0): boolean {
  if (depth > 4) return false;
  const parsed = parseShell(script);
  if (parsed) {
    return (
      parsed.commands.some((c) => runsDanger(guard, c.words, depth)) ||
      parsed.substitutions.some((s) => toolDanger(guard, s, depth + 1))
    );
  }
  // A script the reader cannot follow: its plain words, command by command.
  return script
    .split(/[;&|\n()`'"]+/)
    .map((part) => part.split(/\s+/).flatMap((value) => (value ? [{ value, dynamic: false, quoted: false }] : [])))
    .some((words) => runsDanger(guard, words, depth));
}

/** Whether the command changes the machine (anything beyond inspecting it). */
export function mutatesMachine(c: ProbeCommand): boolean {
  return !inspectsOnly(scriptOf(c)) || changes(judged(c)) || commandDangers(c).length > 0;
}

const KINDS = ['network', 'disk', 'kernel'] as const;

/** The dangers the command carries (empty for inspection and ordinary installs), scripts a shell reads from a here-document included. */
export function commandDangers(c: ProbeCommand): ProvisionDanger[] {
  const found = new Set([c, ...inputScripts(scriptOf(c)).map((script) => ({ script }))].flatMap(ownDangers));
  return KINDS.filter((kind) => found.has(kind));
}

function ownDangers(c: ProbeCommand): ProvisionDanger[] {
  const cleaned = judged(c);
  // A danger path counts only when the command changes something (reading /etc/ssh/sshd_config is inspection).
  const changing = changes(cleaned) || !inspectsOnly(scriptOf(c));
  const paths = changing ? pathsOf(scriptOf(c)) : null;
  const out: ProvisionDanger[] = [];
  for (const kind of KINDS) {
    if (
      DANGER_COMMANDS[kind].some((r) => r.test(cleaned)) ||
      (kind === 'network' && toolDanger(NETWORK_GUARD, scriptOf(c))) ||
      (kind === 'kernel' && toolDanger(KERNEL_GUARD, scriptOf(c))) ||
      (changing && (DANGER_PATHS[kind].test(cleaned) || pathDanger(kind, paths)))
    ) {
      out.push(kind);
    }
  }
  return out;
}

/** The paths a script names, as the shell sees them (quotes removed, `cd` followed, normalized), per command. */
interface NamedPath {
  path: string;
  glob: boolean;
  /** The command removes, moves or recursively changes what it names (a parent directory then counts). */
  recursive: boolean;
}

const RECURSIVE_CHANGE: Record<string, (args: string[]) => boolean> = {
  rm: (a) => a.some((v) => /^-[a-zA-Z]*[rR]|^--recursive$/.test(v)),
  mv: () => true,
  chmod: (a) => a.some((v) => /^-[a-zA-Z]*R|^--recursive$/.test(v)),
  chown: (a) => a.some((v) => /^-[a-zA-Z]*R|^--recursive$/.test(v)),
  chgrp: (a) => a.some((v) => /^-[a-zA-Z]*R|^--recursive$/.test(v)),
  find: (a) => a.some((v) => /^-(delete|exec|execdir)$/.test(v)),
  shred: () => true,
  rsync: (a) => a.some((v) => v.startsWith('--delete')),
};

function pathsOf(script: string, depth = 0): NamedPath[] {
  const parsed = depth < 4 ? parseShell(script) : null;
  if (!parsed) return [];
  const out: NamedPath[] = [];
  let cwd: string | null = null;
  for (const { words } of parsed.commands) {
    const values = words.filter((w) => !w.dynamic || w.value.startsWith('/')).map((w: ShellWord) => w.value);
    let at = values.findIndex((v) => !/^([A-Za-z_]\w*=|sudo$|env$|nice$|nohup$|exec$|xargs$|-)/.test(v));
    if (at < 0) at = values.length;
    const name = posix.basename(values[at] ?? '');
    const args = values.slice(at + 1);
    const recursive = RECURSIVE_CHANGE[name]?.(args) ?? false;
    for (const v of args) {
      if (v.startsWith('-') || v.startsWith('~') || v.includes('$')) continue;
      const abs = v.startsWith('/') ? v : cwd && /^[\w.]/.test(v) ? `${cwd}/${v}` : null;
      if (abs) out.push({ path: posix.normalize(abs).replace(/(.)\/$/, '$1'), glob: /[*?[]/.test(v), recursive });
    }
    if (name === 'cd' || name === 'pushd') {
      const target = args.find((v) => !v.startsWith('-'));
      cwd = target?.startsWith('/')
        ? posix.normalize(target)
        : target && cwd && /^[\w.]/.test(target)
          ? posix.normalize(`${cwd}/${target}`)
          : null;
    }
    // Nested shells: their own paths (and `cd`s).
    if (/^(ba|da|z|k|a)?sh$/.test(name)) {
      const c = args.findIndex((v) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(v));
      if (c >= 0 && args[c + 1] !== undefined) out.push(...pathsOf(args[c + 1]!, depth + 1));
    }
  }
  for (const sub of parsed.substitutions) out.push(...pathsOf(sub, depth + 1));
  return out;
}

/** A shell glob as an anchored regular expression. */
function globRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else if (ch === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) re += '\\[';
      else {
        re += `[${glob
          .slice(i + 1, end)
          .replace(/^!/, '^')
          .replace(/\\/g, '\\\\')}]`;
        i = end;
      }
    } else re += ch.replace(/[.+^${}()|\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

/** Whether a named path is, matches by glob, or (for recursive changes) contains a danger path of this kind. */
function pathDanger(kind: ProvisionDanger, paths: NamedPath[] | null): boolean {
  if (!paths?.length) return false;
  return paths.some((p) =>
    DANGER_PATH_LIST[kind].some((d) => {
      if (DANGER_PATHS[kind].test(p.path)) return true;
      const parents = d.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/') || '/');
      if (p.glob) {
        // A glob as deep as the danger path or deeper: its leading segments must match it; shallower: a parent.
        const segs = p.path.split('/');
        const depth = d.split('/').length;
        if (segs.length >= depth) return globRegex(segs.slice(0, depth).join('/')).test(d);
        return p.recursive && parents.some((x) => globRegex(p.path).test(x));
      }
      return p.recursive && (p.path === '/' || d.startsWith(`${p.path}/`));
    }),
  );
}
