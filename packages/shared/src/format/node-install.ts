// The one-line Docker node install (task VM-1333). Zod-free: part of `@vibem/shared/light` for the CLI.

/** The one-line installer (tasks VM-1332, VM-1479): install.sh of the latest release, never main; `--version` pins the release. */
export const INSTALL_SCRIPT_URL = 'https://github.com/vibemachine-hq/vibemachine/releases/latest/download/install.sh';

/**
 * The one line that installs a Docker node of the master's release and joins it (task VM-1333): install.sh in the
 * node role pulls `ghcr.io/vibemachine-hq/vibemachine:<release_tag>` and its run image, then joins with the token.
 */
export function nodeInstallCommand(input: {
  release_tag: string;
  master: string;
  token: string;
  ca_fingerprint: string | null;
}): string {
  return (
    `curl -fsSL ${INSTALL_SCRIPT_URL} | sh -s -- --role node --version ${input.release_tag} ` +
    `--master ${input.master} --token ${input.token}` +
    (input.ca_fingerprint ? ` --ca-sha256 ${input.ca_fingerprint}` : '')
  );
}
