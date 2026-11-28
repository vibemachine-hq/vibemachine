/**
 * The master's safety guard for provisioning commands (SPEC §17.36 safety rules, task 509). Best effort by design —
 * the skill keeps the agent to the plan — but it makes the hard rules hold against a careless agent:
 * - before the owner approved the plan, only commands that **inspect** the machine run (`mutatesMachine` false);
 * - commands that can cut remote access (`network`), touch disks (`disk`) or the kernel/bootloader/drivers (`kernel`)
 *   run only inside a step the owner approved **for that danger**.
 * Reading (cat /etc/ssh/sshd_config, `iptables -L`, `lsblk`, `ip addr`) is never a danger; changing is.
 */
import type { ProbeCommand, ProvisionDanger } from '@vibem/shared';

/** The command as one text (argv joined; scripts as written). */
export function commandText(c: ProbeCommand): string {
  return 'argv' in c ? c.argv.join(' ') : c.script;
}

/** Redirections that write nothing (to /dev/null or another fd). */
const HARMLESS_REDIRECT = /\d?&?>{1,2}\s*(\/dev\/null\b|&\d|&-)/g;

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
  /\bcurl\b[^|;&\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b|\bwget\b[^|;&\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/,
  // Services, power, users.
  /\bsystemctl\s+(--\S+\s+)*(enable|disable|start|stop|restart|reload|try-restart|mask|unmask|daemon-reload|set-default|isolate|kill|edit|link|preset|reboot|poweroff|halt|suspend|hibernate)\b/,
  /\bservice\s+\S+\s+(start|stop|restart|reload)\b/,
  /(^|[;&|\s(])(reboot|shutdown|poweroff|halt)(\s|$|;)/m,
  /\b(useradd|userdel|usermod|adduser|deluser|groupadd|groupdel|groupmod|gpasswd|chpasswd|chsh|visudo|passwd)\b/,
  /\b(loginctl\s+enable-linger|timedatectl\s+set-|hostnamectl\s+set-|localectl\s+set-)/,
  // Files.
  /(^|[;&|\s(])(rm|rmdir|mv|cp|ln|mkdir|touch|tee|truncate|chmod|chown|chgrp|install|shred|unlink|chattr|setfacl)\s/m,
  /\bsed\s+(-\S+\s+)*-i/,
  /\b(tar\s+\S*x|unzip|patch)\b/,
  /\bcurl\b[^|;&\n]*\s(-o|-O|--output|--remote-name)\b/,
  /\bwget\b(?![^|;&\n]*\s-(q?O-|O\s*-))/,
  /\bdd\s+[^|;&\n]*\bof=/,
  // Containers.
  /\b(docker|podman)\s+(run|create|rm|rmi|start|stop|restart|kill|pull|push|build|load|import|exec|update|prune|network\s+(create|rm|connect|disconnect)|volume\s+(create|rm)|system\s+prune|image\s+(rm|prune|pull)|compose\s+\S*\s*(up|down|rm|pull|build|start|stop|restart))\b/,
];

/** Paths whose change is a danger, by kind. */
const DANGER_PATHS: Record<ProvisionDanger, RegExp> = {
  network:
    /\/etc\/(ssh|network|netplan|NetworkManager|systemd\/network|resolv\.conf|hosts\.allow|hosts\.deny|pam\.d|wireguard|iptables|nftables\.conf|ufw|firewalld)\b|authorized_keys/,
  disk: /\/etc\/(fstab|crypttab|mdadm|lvm)\b|\/dev\/(sd|nvme|vd|xvd|hd|mmcblk|md|dm-|mapper)/,
  kernel:
    /\/boot\/|\/etc\/(default\/grub|grub\.d|modprobe\.d|modules-load\.d|modules\b|sysctl|kernel|dracut|mkinitcpio|initramfs-tools)/,
};

/** Tools/subcommands that are a danger by themselves (only their changing forms). */
const DANGER_COMMANDS: Record<ProvisionDanger, RegExp[]> = {
  network: [
    /\bufw\s+(--\S+\s+)*(enable|disable|allow|deny|reject|limit|delete|insert|reset|default|route|reload)\b/,
    /\b(ip6?tables|ebtables|arptables)(-legacy|-nft)?\s+(.*\s)?(-[AIDRFPXNZE]\b|--(append|insert|delete|replace|flush|policy|new-chain|delete-chain|zero|rename-chain))/,
    /\b(ip6?tables|ebtables)-restore\b|\bnft\s+(-\S+\s+)*(add|delete|flush|insert|replace|create|destroy|-f\b)/,
    /\bfirewall-cmd\s+(.*\s)?--(add|remove|set|change|reload|complete-reload|permanent|panic|new|delete|runtime-to-permanent)/,
    /\bnmcli\s+(-\S+\s+)*(c|con|connection|d|dev|device|r|radio|n|networking|g|general)\s+(up|down|modify|mod|delete|del|add|disconnect|off|set|reload|hostname|reapply|connect)\b/,
    /\bnetplan\s+(apply|try|set|generate)\b|\b(ifdown|ifup|wg-quick|dhclient\s+-r)\b/,
    /\bip\s+(-\S+\s+)*(link|l|addr|address|a|route|r|rule|ru|neigh|n|tunnel|xfrm)\s+(set|add|del|delete|flush|change|replace|append)\b/,
    /\btailscale\s+(down|logout|up|set)\b|\bzerotier-cli\s+(leave|join)\b/,
    /\bsystemctl\s+(--\S+\s+)*(stop|disable|mask|restart|reload|kill|isolate)\s+(.*\s)?\S*(ssh|network|NetworkManager|networkd|resolved|wpa_supplicant|wg-quick|wireguard|tailscale|zerotier|firewalld|ufw|nftables|iptables|netplan|connman|dhcpcd)/,
    /\b(service)\s+\S*(ssh|network|networking|NetworkManager|firewalld|ufw)\S*\s+(stop|restart|reload)\b/,
    /\b(sshd?\s+-[fT]?\s*.*-o|passwd\s+-[ld]|usermod\s+(.*\s)?-[Le])\b/,
  ],
  disk: [
    /\b(mkfs(\.\w+)?|mke2fs|mkswap|wipefs|sfdisk|gdisk|sgdisk|cfdisk|partprobe|pvcreate|pvremove|vgcreate|vgremove|vgextend|lvcreate|lvremove|lvextend|lvresize|lvreduce|resize2fs|xfs_growfs|btrfs\s+(device|filesystem\s+resize)|cryptsetup|mdadm\s+--(create|grow|remove|fail|zero-superblock)|zpool\s+(create|destroy|add|attach)|blkdiscard|badblocks\s+-w)\b/,
    /\bfdisk\s+(?!-l\b)\S/,
    /\bparted\s+(-\S+\s+)*\S+\s+(?!print\b|unit\b)(mklabel|mkpart|rm|resizepart|name|set|toggle|rescue)\b|\bparted\s+(-\S+\s+)*-s\s+\S+\s+(mklabel|mkpart|rm|resizepart)/,
    /\bdd\s+[^|;&\n]*\bof=\/dev\//,
    /(^|[;&|\s(])(u?mount)\s+(-\S+\s+)*\/dev\//m,
    /\bswapon\s+\/dev\/|\bswapoff\s+(-a|\/dev\/)/,
  ],
  kernel: [
    /\b(grub-install|grub2-install|update-grub2?|grub2?-mkconfig|grubby|bootctl\s+(install|update|remove|set-default)|efibootmgr\s+(.*\s)?-[cbBoaAnN]|kernel-install|update-initramfs|dracut|mkinitcpio|rpi-eeprom-update|rpi-eeprom-config|flash-kernel)\b/,
    /\b(modprobe\s+(?!-n\b|--dry-run\b)|rmmod|insmod|depmod|dkms\s+(install|remove|build|autoinstall))/,
    /\bsysctl\s+(.*\s)?(-w|-p|--system|--load|\S+=\S+)/,
    /\b(install|in|add|remove|purge|erase|-S\S*|-R\S*)\s+(.*\s)?(linux-image|linux-headers|linux-modules|linux-generic|linux-firmware|kernel(-core|-devel|-modules)?|nvidia-(driver|dkms|open|kernel)\S*|akmod-nvidia|kmod-nvidia\S*|raspberrypi-kernel|linux(-lts|-zen)?)\b/,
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

function changes(cleaned: string): boolean {
  return writesFile(cleaned) || MUTATING.some((r) => r.test(cleaned));
}

/** Whether the command changes the machine (anything beyond inspecting it). */
export function mutatesMachine(c: ProbeCommand): boolean {
  return changes(commandText(c).replace(HARMLESS_REDIRECT, ' ')) || commandDangers(c).length > 0;
}

/** The dangers the command carries (empty for inspection and ordinary installs). */
export function commandDangers(c: ProbeCommand): ProvisionDanger[] {
  const cleaned = commandText(c).replace(HARMLESS_REDIRECT, ' ');
  // A danger path counts only when the command changes something (reading /etc/ssh/sshd_config is inspection).
  const changing = changes(cleaned);
  const out: ProvisionDanger[] = [];
  for (const kind of ['network', 'disk', 'kernel'] as const) {
    if (DANGER_COMMANDS[kind].some((r) => r.test(cleaned)) || (changing && DANGER_PATHS[kind].test(cleaned))) {
      out.push(kind);
    }
  }
  return out;
}
