// Owner check evidence (task VM-1662): zod-free, so the CLI's light entry can use it.

/**
 * Where a run verified the work before handing a check to the owner (task VM-1662): `docker` (containers in the run,
 * incl. foreign architectures under QEMU), `test_machine` (a throwaway test machine, VM-534), `fixtures` (recorded
 * fixtures or fakes) or `none` (nothing the run has could check it; `reason` says why).
 */
export const OWNER_CHECK_VERIFIED_IN = ['docker', 'test_machine', 'fixtures', 'none'] as const;
export type OwnerCheckVerifiedIn = (typeof OWNER_CHECK_VERIFIED_IN)[number];

/** How the owner check card names each place (task VM-1662): "verified in a test machine". */
export const OWNER_CHECK_VERIFIED_IN_LABELS: Record<OwnerCheckVerifiedIn, string> = {
  docker: 'Docker',
  test_machine: 'a test machine',
  fixtures: 'fixtures',
  none: 'nothing',
};

/** One step only a person can do (task VM-3124): what to do, what to look for and about how long it takes. */
export interface OwnerStep {
  do: string;
  look_for: string;
  minutes: number;
}

const GIT_OR_BUILD = [
  /\bgit\s+(clone|fetch|pull|push|checkout|switch|worktree|merge|rebase|reset|stash|apply|commit|log|status|diff)\b/i,
  /\b(npm|pnpm|yarn|bun)\s+(i|ci|install|run|build|exec|test|add)\b/,
  /\b(make\s+(install|build|-j)|cmake|gradlew?\s|mvn\s|cargo\s+\w|go\s+(build|mod)\b|(docker|podman)\s+(build|buildx|run|compose|image)\b)/,
  /\b(makepkg|dpkg-buildpackage|rpmbuild|flatpak-builder|xcodebuild|nix-build)\b/,
  /\b(re)?build\s+(the\s+|a\s+|this\s+)?(package|image|binary|apk|branch|project)\b/i,
  /\bcheck\s+out\s+(the\s+|this\s+)?branch\b/i,
];
const COMMANDS = [
  /\b(sudo|systemctl|journalctl|scp|rsync|curl|wget)\s+\S/,
  /\bssh\s+(-|\S+@)/,
  /\b(apt(-get)?|dnf|yum|zypper|apk|brew|pip3?|flatpak|snap)\s+(install|add|update|upgrade)\b/,
  /\b(pacman\s+-S|dpkg\s+-i|rpm\s+-[iU]|adb\s+\S)/,
];

const found = (text: string, patterns: readonly RegExp[]) => {
  for (const re of patterns) {
    const m = re.exec(text);
    if (m) return m[0].trim();
  }
  return null;
};

/** The git command or build in a step, which a run can always do (task VM-3124); null = none. */
export const gitOrBuildIn = (text: string): string | null => found(text, GIT_OR_BUILD);

/** What in an owner step is a run's work (git, a build, a shell command); null = nothing. */
export const runWorkIn = (text: string): string | null => gitOrBuildIn(text) ?? found(text, COMMANDS);

/** A place name for comparing: "Living-room TV" and "living room tv" are the same place. */
export const placeKey = (place: string): string => place.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** `about 5 min`, `about 1 h 10 min`. */
export function aboutMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `about ${[h ? `${h} h` : '', m || !h ? `${m} min` : ''].filter(Boolean).join(' ')}`;
}

/** The run's part of a split owner check (task VM-3124) as a task block and `vibem task show` print it. */
export function runPartLines(
  key: string,
  check: { run_steps: readonly string[]; owner_steps: readonly OwnerStep[]; place: string | null },
): string[] {
  const n = check.owner_steps.length;
  return [
    `Owner check${check.place ? ` (${check.place})` : ''}: the test run does these steps and repeats each one with its ` +
      `result in the verify note; what it cannot do: \`vibem task wait-owner ${key} --run-cannot "<why>"\``,
    ...check.run_steps.map((s) => `- ${s}`),
    n
      ? `The verify then files the owner's card with ${n} step${n === 1 ? '' : 's'}: ${check.owner_steps.map((s) => s.do).join('; ')}`
      : 'Nothing is left for the owner after them.',
  ];
}
